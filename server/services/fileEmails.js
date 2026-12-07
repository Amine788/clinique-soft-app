// File d'envoi des e-mails de NextClinic, avec plafonds par heure et par jour (quota du compte SMTP).
//
// - Tout e-mail est d'abord enregistré (table file_emails), puis envoyé si le plafond le permet.
// - Ordre : priorité (compte, puis interne, puis patient), puis ancienneté.
// - Une réserve du plafond est gardée pour les e-mails de compte (activation, mot de passe, invitation) :
//   les e-mails aux patients s'arrêtent avant, pour qu'un lien d'activation puisse toujours partir.
// - Au-delà du plafond, les e-mails attendent la fenêtre suivante et l'administrateur de la plateforme
//   est alerté (au plus une alerte par heure, envoyée hors plafond).
// - Échec temporaire : nouvel essai avec délai croissant ; destinataire refusé ou trop d'échecs : abandonné.
//
// La logique est indépendante du stockage (creerFileEmails({ stockage })) : tests sans base possibles.
import { Op } from 'sequelize';
import { integerSetting, configuredValue } from './externalConfig.js';

export const PRIORITES = { compte: 1, interne: 2, patient: 3 };
const HEURE_MS = 60 * 60 * 1000;
const JOUR_MS = 24 * HEURE_MS;
export const TENTATIVES_MAX = 5;
const CONSERVATION_MS = 30 * JOUR_MS;
const RESERVATION_PERIMEE_MS = 10 * 60 * 1000;
const LOT_MAX = 200;
// Erreurs qui ne passeront pas en réessayant
const ERREURS_DEFINITIVES = new Set(['EMAIL_RECIPIENT_REJECTED']);

/** Plafonds lus dans l'environnement (valeurs par défaut prudentes pour un compte Gmail ou un petit relais) */
export function limitesEnvoi(env = process.env) {
    const parHeure = integerSetting(env.SMTP_MAX_PAR_HEURE, 100, 1, 100000, 'SMTP_MAX_PAR_HEURE');
    const parJour = integerSetting(env.SMTP_MAX_PAR_JOUR, 450, 1, 1000000, 'SMTP_MAX_PAR_JOUR');
    const reservePourcent = integerSetting(env.SMTP_RESERVE_COMPTES_POURCENT, 20, 0, 90, 'SMTP_RESERVE_COMPTES_POURCENT');
    return {
        parHeure,
        parJour,
        // Part du plafond que les e-mails de priorité « patient » ne peuvent pas utiliser
        reserveHeure: Math.floor(parHeure * reservePourcent / 100),
        reserveJour: Math.floor(parJour * reservePourcent / 100),
    };
}

const delaiNouvelEssai = tentatives => Math.min(2 ** tentatives, 60) * 60 * 1000;

/**
 * stockage : voir stockageSequelize ci-dessous (ou un stockage en mémoire dans les tests)
 * transport : { sendMail(message) } (services/emailTransport.js)
 * alerter : appelé quand des e-mails restent en attente faute de quota ({ enAttente, envoyesHeure, envoyesJour, limites })
 */
export function creerFileEmails({ stockage, transport, env = process.env, horloge = () => new Date(), alerter = () => {}, intervalleAlerteMs = HEURE_MS }) {
    let derniereAlerte = 0;
    let chaine = Promise.resolve();

    async function passe() {
        const maintenant = horloge();
        const limites = limitesEnvoi(env);
        let envoyesHeure = await stockage.compterEnvoyes(new Date(maintenant.getTime() - HEURE_MS));
        let envoyesJour = await stockage.compterEnvoyes(new Date(maintenant.getTime() - JOUR_MS));
        const resultat = { envoyes: 0, enAttente: 0, abandonnes: 0, echecs: 0 };

        for (const email of await stockage.aTraiter(maintenant, LOT_MAX)) {
            if (email.expireLe && new Date(email.expireLe) <= maintenant) {
                await stockage.abandonner(email.id, 'EMAIL_EXPIRE');
                resultat.abandonnes++;
                continue;
            }
            const reserve = email.priorite >= PRIORITES.patient;
            const maxHeure = limites.parHeure - (reserve ? limites.reserveHeure : 0);
            const maxJour = limites.parJour - (reserve ? limites.reserveJour : 0);
            if (envoyesHeure >= maxHeure || envoyesJour >= maxJour) {
                resultat.enAttente++;
                continue; // un e-mail de priorité plus haute plus loin dans la liste peut encore passer (réserve)
            }
            if (!await stockage.reserver(email.id, maintenant)) continue; // déjà pris par une autre passe

            try {
                await transport.sendMail(email.message);
                await stockage.marquerEnvoye(email.id, horloge());
                envoyesHeure++;
                envoyesJour++;
                resultat.envoyes++;
            } catch (err) {
                const tentatives = email.tentatives + 1;
                const code = String(err.code || 'EMAIL_UNAVAILABLE').slice(0, 60);
                if (ERREURS_DEFINITIVES.has(code) || tentatives >= TENTATIVES_MAX) {
                    await stockage.abandonner(email.id, code, tentatives);
                    resultat.abandonnes++;
                } else {
                    await stockage.reporter(email.id, { tentatives, erreur: code, prochainEssai: new Date(maintenant.getTime() + delaiNouvelEssai(tentatives)) });
                    resultat.echecs++;
                }
                console.error(`[EMAIL] Envoi #${email.id} (${email.categorie}) en échec : ${code}`);
            }
        }

        if (resultat.enAttente && maintenant.getTime() - derniereAlerte >= intervalleAlerteMs) {
            derniereAlerte = maintenant.getTime();
            console.error(`[EMAIL] Plafond d'envoi atteint : ${resultat.enAttente} e-mail(s) en attente (${envoyesHeure}/${limites.parHeure} cette heure, ${envoyesJour}/${limites.parJour} sur 24 h)`);
            try {
                await alerter({ enAttente: resultat.enAttente, envoyesHeure, envoyesJour, limites });
            } catch (err) {
                console.error('[EMAIL] Alerte de plafond non envoyée :', err.code || err.message);
            }
        }
        return resultat;
    }

    // Une seule passe à la fois dans ce processus : deux passes simultanées dépasseraient le plafond
    const traiter = () => {
        const suivante = chaine.then(passe);
        chaine = suivante.catch(() => {});
        return suivante;
    };

    return {
        traiter,
        /** Enregistre l'e-mail puis tente l'envoi ; renvoie { id, statut: 'envoye' | 'en_attente' | 'abandonne' } */
        async mettreEnFile(categorie, message, { expireLe = null } = {}) {
            const priorite = PRIORITES[categorie];
            if (!priorite) throw new Error(`Catégorie d'e-mail inconnue : ${categorie}`);
            const id = await stockage.ajouter({ priorite, categorie, message, expireLe });
            await traiter();
            return { id, statut: await stockage.statut(id) };
        },
        /** Au démarrage : les e-mails réservés par un processus arrêté en cours d'envoi reviennent dans la file */
        liberer: () => stockage.libererReservations(new Date(horloge().getTime() - RESERVATION_PERIMEE_MS)),
        purger: () => stockage.purger(new Date(horloge().getTime() - CONSERVATION_MS)),
    };
}

/** Stockage dans la table file_emails (models/fileEmail.js) */
export function stockageSequelize(FileEmail) {
    const terminer = (id, champs) => FileEmail.update({ message: null, reserveLe: null, ...champs }, { where: { id } });
    return {
        async ajouter({ priorite, categorie, message, expireLe }) {
            const ligne = await FileEmail.create({ priorite, categorie, message: JSON.stringify(message), expireLe });
            return ligne.id;
        },
        compterEnvoyes: depuis => FileEmail.count({ where: { statut: 'envoye', envoyeLe: { [Op.gte]: depuis } } }),
        async aTraiter(maintenant, limite) {
            const lignes = await FileEmail.findAll({
                where: { statut: 'en_attente', [Op.or]: [{ prochainEssai: null }, { prochainEssai: { [Op.lte]: maintenant } }] },
                order: [['priorite', 'ASC'], ['id', 'ASC']],
                limit: limite,
            });
            return lignes.map(l => ({
                id: l.id, priorite: l.priorite, categorie: l.categorie, tentatives: l.tentatives, expireLe: l.expireLe,
                message: JSON.parse(l.message),
            }));
        },
        async reserver(id, maintenant) {
            const [n] = await FileEmail.update({ statut: 'en_cours', reserveLe: maintenant }, { where: { id, statut: 'en_attente' } });
            return n === 1;
        },
        marquerEnvoye: (id, quand) => terminer(id, { statut: 'envoye', envoyeLe: quand, derniereErreur: null }),
        abandonner: (id, erreur, tentatives) => terminer(id, { statut: 'abandonne', derniereErreur: erreur, ...(tentatives !== undefined && { tentatives }) }),
        reporter: (id, { tentatives, erreur, prochainEssai }) => FileEmail.update(
            { statut: 'en_attente', reserveLe: null, tentatives, derniereErreur: erreur, prochainEssai }, { where: { id } }),
        statut: async id => (await FileEmail.findByPk(id, { attributes: ['statut'] }))?.statut,
        libererReservations: avant => FileEmail.update(
            { statut: 'en_attente', reserveLe: null }, { where: { statut: 'en_cours', reserveLe: { [Op.lt]: avant } } }),
        purger: avant => FileEmail.destroy({ where: { statut: ['envoye', 'abandonne'], updatedAt: { [Op.lt]: avant } } }),
    };
}

/** Destinataire des alertes internes (plafond atteint) */
export const destinataireAlertes = (env = process.env) => configuredValue(env.ADMIN_NOTIFICATION_EMAIL);
