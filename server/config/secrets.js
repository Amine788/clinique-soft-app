// Secrets propres à NextClinic, lus uniquement dans l'environnement : jamais de valeur par défaut dans le code.
// Un secret écrit dans le code ou trop court permettrait de fabriquer une session valide pour n'importe quel compte.
//
// Hors production, l'absence ou « change-me » bloque toujours le démarrage ; un secret court est seulement signalé.
// En production (NODE_ENV=production), le démarrage échoue si le secret est absent, connu ou faible.

export const LONGUEUR_MIN_SECRET = 32;
const VARIETE_MIN = 10; // caractères distincts : refuse « aaaa… » ou « 1212… »

// Valeurs d'exemple ou de démonstration déjà vues dans des fichiers .env
const SECRETS_CONNUS = new Set([
    'change-me', 'changeme', 'change_me', 'secret', 'jwt-secret', 'jwt_secret', 'jwtsecret',
    'your-secret', 'your_secret', 'mysecret', 'my-secret', 'password', 'motdepasse',
    'clinicsoft-secret', 'nextclinic-secret', 'supersecret', 'test',
]);

export const estProduction = (env = process.env) => env.NODE_ENV === 'production';

/** Raison pour laquelle le secret est faible, ou null s'il est acceptable */
export function faiblesseSecret(valeur) {
    if (!valeur) return 'absent';
    if (SECRETS_CONNUS.has(valeur.trim().toLowerCase())) return 'valeur d\'exemple connue';
    if (valeur.length < LONGUEUR_MIN_SECRET) return `trop court (${LONGUEUR_MIN_SECRET} caractères minimum)`;
    if (new Set(valeur).size < VARIETE_MIN) return 'pas assez aléatoire';
    return null;
}

/**
 * Lit un secret obligatoire. `nom` sert aux messages ; les messages commencent par « <NOM> manquant »
 * pour que le journal de démarrage dise immédiatement quelle variable corriger.
 */
export function lireSecret(nom, env = process.env, { avertir = console.warn } = {}) {
    const valeur = env[nom];
    const faiblesse = faiblesseSecret(valeur);
    if (!faiblesse) return valeur;
    const bloquant = estProduction(env) || faiblesse === 'absent' || valeur === 'change-me';
    const message = `${nom} manquant ou faible (${faiblesse}) : définissez un secret long et aléatoire, propre à NextClinic `
        + '(ex. « openssl rand -hex 48 »), dans server/.env ou les variables de l\'hébergeur.';
    if (bloquant) throw new Error(message);
    avertir(`⚠️  ${message} Démarrage autorisé hors production seulement.`);
    return valeur;
}

export const secretJwt = (env = process.env, options) => lireSecret('JWT_SECRET', env, options);
