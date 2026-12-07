// File d'envoi des e-mails : plafonds par heure et par jour, priorité des e-mails de compte, réserve,
// alerte de l'administrateur, nouveaux essais, expiration. Logique testée avec un stockage en mémoire
// (aucune base ni aucun serveur SMTP) ; le stockage en base (stockageSequelize) suit la même interface.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { creerFileEmails, limitesEnvoi, PRIORITES, TENTATIVES_MAX } from '../services/fileEmails.js';

function stockageMemoire() {
    const lignes = [];
    const trouver = id => lignes.find(l => l.id === id);
    return {
        lignes,
        async ajouter({ priorite, categorie, message, expireLe }) {
            const id = lignes.length + 1;
            lignes.push({ id, priorite, categorie, message, expireLe, statut: 'en_attente', tentatives: 0, prochainEssai: null });
            return id;
        },
        compterEnvoyes: async depuis => lignes.filter(l => l.statut === 'envoye' && l.envoyeLe >= depuis).length,
        aTraiter: async (maintenant, limite) => lignes
            .filter(l => l.statut === 'en_attente' && (!l.prochainEssai || l.prochainEssai <= maintenant))
            .sort((a, b) => a.priorite - b.priorite || a.id - b.id).slice(0, limite).map(l => ({ ...l })),
        async reserver(id) { const l = trouver(id); if (l.statut !== 'en_attente') return false; l.statut = 'en_cours'; return true; },
        async marquerEnvoye(id, quand) { Object.assign(trouver(id), { statut: 'envoye', envoyeLe: quand, message: null }); },
        async abandonner(id, erreur, tentatives) { Object.assign(trouver(id), { statut: 'abandonne', erreur, message: null }, tentatives !== undefined && { tentatives }); },
        async reporter(id, { tentatives, erreur, prochainEssai }) { Object.assign(trouver(id), { statut: 'en_attente', tentatives, erreur, prochainEssai }); },
        statut: async id => trouver(id).statut,
        libererReservations: async () => {},
        purger: async () => {},
    };
}

function banc({ env = {}, echec } = {}) {
    let maintenant = new Date('2026-12-07T10:00:00Z');
    const envoyes = [];
    const alertes = [];
    const stockage = stockageMemoire();
    const file = creerFileEmails({
        stockage,
        env,
        horloge: () => new Date(maintenant),
        transport: { sendMail: async message => { if (echec) await echec(message); envoyes.push(message); } },
        alerter: async infos => { alertes.push(infos); },
    });
    return { file, stockage, envoyes, alertes, avancer: ms => { maintenant = new Date(maintenant.getTime() + ms); } };
}

const msg = (to, sujet = 'Test') => ({ from: 'plateforme@nextclinic.test', to, subject: sujet, html: '<p>Test</p>' });
const HEURE = 60 * 60 * 1000;

test('Plafonds : valeurs par défaut et validation de la configuration', () => {
    assert.deepEqual(limitesEnvoi({}), { parHeure: 100, parJour: 450, reserveHeure: 20, reserveJour: 90 });
    assert.deepEqual(limitesEnvoi({ SMTP_MAX_PAR_HEURE: '10', SMTP_MAX_PAR_JOUR: '30', SMTP_RESERVE_COMPTES_POURCENT: '50' }),
        { parHeure: 10, parJour: 30, reserveHeure: 5, reserveJour: 15 });
    assert.throws(() => limitesEnvoi({ SMTP_MAX_PAR_HEURE: '0' }), err => err.code === 'SERVICE_CONFIGURATION_INVALID');
    assert.throws(() => limitesEnvoi({ SMTP_MAX_PAR_JOUR: 'beaucoup' }), err => err.code === 'SERVICE_CONFIGURATION_INVALID');
});

test('Plafond horaire : au-delà, les e-mails attendent la fenêtre suivante et l’administrateur est alerté une fois', async () => {
    const { file, envoyes, alertes, avancer } = banc({ env: { SMTP_MAX_PAR_HEURE: '3', SMTP_RESERVE_COMPTES_POURCENT: '0' } });
    const resultats = [];
    for (let i = 1; i <= 5; i++) resultats.push(await file.mettreEnFile('compte', msg(`c${i}@test.test`)));
    assert.deepEqual(resultats.map(r => r.statut), ['envoye', 'envoye', 'envoye', 'en_attente', 'en_attente']);
    assert.equal(envoyes.length, 3);
    assert.equal(alertes.length, 1, 'une seule alerte par heure, même si plusieurs e-mails attendent');
    assert.equal(alertes[0].limites.parHeure, 3);

    avancer(HEURE + 1000);
    const passe = await file.traiter();
    assert.equal(passe.envoyes, 2, 'les e-mails en attente partent dans la fenêtre suivante');
    assert.deepEqual(envoyes.map(e => e.to), ['c1@test.test', 'c2@test.test', 'c3@test.test', 'c4@test.test', 'c5@test.test']);
});

test('Plafond journalier : compté sur 24 h glissantes', async () => {
    const { file, envoyes, avancer } = banc({ env: { SMTP_MAX_PAR_HEURE: '100', SMTP_MAX_PAR_JOUR: '4', SMTP_RESERVE_COMPTES_POURCENT: '0' } });
    for (let i = 0; i < 4; i++) { await file.mettreEnFile('interne', msg(`i${i}@test.test`)); avancer(2 * HEURE); }
    assert.equal((await file.mettreEnFile('interne', msg('trop@test.test'))).statut, 'en_attente');
    avancer(17 * HEURE); // le premier envoi sort de la fenêtre de 24 h
    assert.equal((await file.traiter()).envoyes, 1);
    assert.equal(envoyes.at(-1).to, 'trop@test.test');
});

test('Priorité : les e-mails de compte passent avant les rappels patients en attente', async () => {
    const { file, envoyes, avancer } = banc({ env: { SMTP_MAX_PAR_HEURE: '2', SMTP_RESERVE_COMPTES_POURCENT: '0' } });
    await file.mettreEnFile('patient', msg('p1@test.test'));
    await file.mettreEnFile('patient', msg('p2@test.test'));
    // Plafond atteint : tout attend
    await file.mettreEnFile('patient', msg('p3@test.test'));
    await file.mettreEnFile('interne', msg('equipe@test.test'));
    await file.mettreEnFile('compte', msg('activation@test.test'));
    avancer(HEURE + 1000);
    await file.traiter();
    assert.deepEqual(envoyes.slice(2).map(e => e.to), ['activation@test.test', 'equipe@test.test'],
        'à la réouverture : compte, puis interne ; le rappel patient attend encore');
    assert.equal(PRIORITES.compte < PRIORITES.interne && PRIORITES.interne < PRIORITES.patient, true);
});

test('Réserve : les e-mails patients s’arrêtent avant le plafond, un lien d’activation peut encore partir', async () => {
    const { file, envoyes } = banc({ env: { SMTP_MAX_PAR_HEURE: '10', SMTP_RESERVE_COMPTES_POURCENT: '20' } });
    const statuts = [];
    for (let i = 0; i < 10; i++) statuts.push((await file.mettreEnFile('patient', msg(`p${i}@test.test`))).statut);
    assert.equal(statuts.filter(s => s === 'envoye').length, 8, 'patients limités à 80 % du plafond');
    assert.equal((await file.mettreEnFile('compte', msg('activation@test.test'))).statut, 'envoye');
    assert.equal((await file.mettreEnFile('compte', msg('motdepasse@test.test'))).statut, 'envoye');
    assert.equal((await file.mettreEnFile('compte', msg('encore@test.test'))).statut, 'en_attente', 'plafond total respecté');
    assert.equal(envoyes.length, 10);
});

test('Échecs : nouvel essai différé, abandon après plusieurs échecs ou destinataire refusé ; contenu effacé', async () => {
    let panne = true;
    const { file, stockage, envoyes, avancer } = banc({ echec: async message => {
        if (message.to === 'refuse@test.test') throw Object.assign(new Error('550'), { code: 'EMAIL_RECIPIENT_REJECTED' });
        if (panne) throw Object.assign(new Error('timeout'), { code: 'EMAIL_TIMEOUT' });
    } });
    assert.equal((await file.mettreEnFile('compte', msg('ok@test.test'))).statut, 'en_attente', 'panne passagère : en attente');
    assert.equal(stockage.lignes[0].tentatives, 1);
    assert.equal((await file.traiter()).envoyes, 0, 'pas de nouvel essai avant le délai');
    panne = false;
    avancer(5 * 60 * 1000);
    assert.equal((await file.traiter()).envoyes, 1);
    assert.equal(stockage.lignes[0].statut, 'envoye');
    assert.equal(stockage.lignes[0].message, null, 'contenu effacé après envoi');

    assert.equal((await file.mettreEnFile('compte', msg('refuse@test.test'))).statut, 'abandonne', 'destinataire refusé : abandon immédiat');
    assert.equal(stockage.lignes[1].message, null);

    panne = true;
    await file.mettreEnFile('compte', msg('panne@test.test'));
    for (let i = 0; i < TENTATIVES_MAX; i++) { avancer(2 * HEURE); await file.traiter(); }
    assert.equal(stockage.lignes[2].statut, 'abandonne');
    assert.equal(stockage.lignes[2].tentatives, TENTATIVES_MAX);
    assert.equal(envoyes.length, 1);
});

test('Expiration : un rappel qui n’a pas pu partir avant l’heure du rendez-vous est abandonné', async () => {
    const { file, envoyes, avancer } = banc({ env: { SMTP_MAX_PAR_HEURE: '1', SMTP_RESERVE_COMPTES_POURCENT: '0' } });
    await file.mettreEnFile('compte', msg('activation@test.test'));
    const rappel = await file.mettreEnFile('patient', msg('patient@test.test'), { expireLe: new Date('2026-12-07T10:30:00Z') });
    assert.equal(rappel.statut, 'en_attente');
    avancer(HEURE + 1000);
    const passe = await file.traiter();
    assert.equal(passe.abandonnes, 1);
    assert.equal(envoyes.length, 1);
});

test('Une seule passe à la fois : deux traitements simultanés ne dépassent pas le plafond', async () => {
    const { file, stockage, envoyes } = banc({ env: { SMTP_MAX_PAR_HEURE: '2', SMTP_RESERVE_COMPTES_POURCENT: '0' } });
    for (let i = 0; i < 5; i++) await stockage.ajouter({ priorite: 1, categorie: 'compte', message: msg(`c${i}@test.test`) });
    await Promise.all([file.traiter(), file.traiter(), file.traiter()]);
    assert.equal(envoyes.length, 2);
});
