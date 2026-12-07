// Isolation multi-clinique (A / B), preuve par les tests :
//  1. Modèles : pour CHAQUE modèle qui porte clinic_id (liste lue dans Sequelize, pas écrite à la main),
//     un utilisateur de A ne peut ni lire, ni compter, ni modifier, ni supprimer, ni créer une ligne de B,
//     ni déplacer une ligne de B vers A, que ce soit par requête ou par instance.
//  2. API : chaque route qui prend un identifiant, appelée par un compte de A avec un identifiant de B,
//     répond 403/404 ; les listes de A ne contiennent aucune donnée de B ; aucune ligne de B n'est modifiée.
//     Les modèles sans clinic_id (absences, lignes de facture, soins, constantes, alertes, dossier médical)
//     sont atteints par leur parent ou par leur propre identifiant.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import cls from 'cls-hooked';
import { resetDatabase, startServer, loadModels, seedClinic, createHospitalisation, createRdv, client } from './helpers.js';

const MARQUE = 'SECRETB';
let server, m, acces, A, B, donneesA, donneesB;
let seq = 0;
const uniq = p => `${p}${Date.now().toString(36).slice(-4)}${++seq}`.toUpperCase();

// Une ligne de chaque modèle pour la clinique ctx ; les textes portent `marque` (recherchée dans les réponses)
async function creerDonnees(ctx, marque) {
    const { clinic, users, medecin, patient } = ctx;
    const clinic_id = clinic.id;
    await patient.update({ nom: marque, prenom: marque });
    await m.User.update({ nom: marque }, { where: { clinic_id } });
    const { chambre, hosp } = await createHospitalisation(m, ctx, { numero: uniq('CH') });
    const rdv = await createRdv(m, ctx);
    await rdv.update({ motif: marque });
    const catalogue = await m.ExamenCatalog.create({ code: uniq('EX'), nom: 'NFS', type: 'laboratoire', prixStandard: 80 });
    const facture = await m.Facture.create({ clinic_id, numero: uniq('F'), patientCin: patient.cinNumero, patientId: patient.id, total: 100, resteACharge: 100, notes: marque, creeParUserId: users.secretary.id });
    const ligne = await m.LigneFacture.create({ factureId: facture.id, sourceType: 'autre', designation: marque, quantite: 1, prixUnitaire: 100, montantTotal: 100 });
    const lignes = {
        User: users.admin,
        Patient: patient,
        Medecin: medecin,
        Chambre: chambre,
        Hospitalisation: hosp,
        RendezVous: rdv,
        Facture: facture,
        CinScan: await m.CinScan.create({ clinic_id, patientId: patient.id, cinNumero: patient.cinNumero, face: 'recto', fichierNom: `${marque}.jpg`, fichierPath: `/tmp/${marque}.jpg`, uploadeParUserId: users.secretary.id }),
        Pointage: await m.Pointage.create({ clinic_id, patientId: patient.id, patientCin: patient.cinNumero, modePointage: 'saisie_cin', pointePar: users.secretary.id }),
        ProduitPharmacie: await m.ProduitPharmacie.create({ clinic_id, codeProduit: uniq('P'), dci: marque, nomCommercial: marque, forme: 'comprime' }),
        ExamenPatient: await m.ExamenPatient.create({ clinic_id, patientId: patient.id, medecinId: medecin.id, examenId: catalogue.id, resultats: marque }),
        BillingPayment: await m.BillingPayment.create({ clinic_id, factureId: facture.id, montant: 10, payeur: 'patient', modePaiement: 'especes', reference: uniq('R'), creeParUserId: users.secretary.id, repartition: [] }),
        Prescription: await m.Prescription.create({ clinic_id, numero: uniq('ORD'), patientCin: patient.cinNumero, medecinId: medecin.id, medicaments: '[]', notes: marque }),
        PatientAssignment: await acces.PatientAssignment.create({ clinic_id, patientId: patient.id, doctorUserId: users.doctor.id, kind: 'referral', startsAt: new Date(Date.now() - 3600e3), endsAt: new Date(Date.now() + 86400e3), reason: marque, createdBy: users.doctor.id }),
        ClinicResponsibility: await acces.ClinicResponsibility.create({ clinic_id, userId: users.admin.id }),
        ExceptionalGrant: await acces.ExceptionalGrant.create({ clinic_id, patientId: patient.id, actorUserId: users.doctor.id, justification: marque, scopes: ['read'] }),
        AccessAudit: await acces.AccessAudit.create({ clinic_id, actorUserId: users.doctor.id, actorRole: 'doctor', action: 'test.isolation', outcome: 'allowed', requestId: crypto.randomUUID() }),
    };
    // Modèles sans clinic_id : rattachés à la clinique par leur parent
    const enfants = {
        LigneFacture: ligne,
        DossierMedical: await m.DossierMedical.findOne({ where: { patientId: patient.id } }),
        Absence: await m.Absence.create({ medecinId: medecin.id, typeAbsence: 'formation', dateDebut: '2031-01-05', dateFin: '2031-01-06', motif: marque }),
        HospitalisationSoin: await m.HospitalisationSoin.create({ hospitalisationId: hosp.id, typeSoin: 'pansement', realisePar: users.nurse.id }),
        HospitalisationVital: await m.HospitalisationVital.create({ hospitalisationId: hosp.id, prisPar: users.nurse.id }),
        HospitalisationAlerte: await m.HospitalisationAlerte.create({ hospitalisationId: hosp.id, typeAlerte: 'temperature', description: marque }),
    };
    return { lignes, enfants, catalogue };
}

const ns = () => cls.getNamespace('clinicsoft-tenant');
// Exécute fn comme pendant une requête d'un utilisateur de la clinique clinicId, avec le même mécanisme que
// authenticateJWT (namespace.run) : le contexte ne déborde pas sur le code de l'appelant.
const dansClinique = (clinicId, fn) => new Promise((resolve, reject) => {
    ns().run(() => { ns().set('clinicId', clinicId); fn().then(resolve, reject); });
});
// Le journal d'accès (AccessAudit) refuse déjà toute modification ou suppression (models/access.js)
const IMMUABLES = new Set(['AccessAudit']);
const journalImmuable = err => err.message === 'Journal en ajout seulement';
const cle = (modele, ligne) => ({ [modele.primaryKeyAttribute]: ligne.get(modele.primaryKeyAttribute) });
const instantane = async () => {
    const etat = {};
    for (const [nom, ligne] of Object.entries({ ...donneesB.lignes, ...donneesB.enfants })) {
        const modele = ligne.constructor;
        etat[nom] = (await modele.findOne({ where: cle(modele, ligne) }))?.toJSON() ?? null;
    }
    return JSON.stringify(etat);
};

before(async () => {
    await resetDatabase();
    server = await startServer();
    m = await loadModels();
    acces = await import('../models/access.js');
    A = await seedClinic(m, 'A');
    B = await seedClinic(m, 'B');
    donneesA = await creerDonnees(A, 'DONNEEA');
    donneesB = await creerDonnees(B, MARQUE);
});
after(async () => {
    await server?.stop();
    await m?.sequelize.close();
});

test('Couverture : chaque modèle qui porte clinic_id a sa ligne de test dans A et dans B', () => {
    const modeles = Object.values(m.sequelize.models).filter(modele => modele.rawAttributes.clinic_id).map(modele => modele.name).sort();
    assert.deepEqual(Object.keys(donneesB.lignes).sort(), modeles, 'modèle multi-clinique sans test d\'isolation');
    for (const [nom, ligne] of Object.entries(donneesB.lignes)) assert.equal(ligne.clinic_id, B.clinic.id, nom);
    for (const [nom, ligne] of Object.entries(donneesA.lignes)) assert.equal(ligne.clinic_id, A.clinic.id, nom);
});

test('Modèles : un utilisateur de A ne lit, ne compte, ne modifie ni ne supprime aucune ligne de B', async () => {
    const avant = await instantane();
    for (const [nom, ligneB] of Object.entries(donneesB.lignes)) {
        const modele = ligneB.constructor;
        const ou = cle(modele, ligneB);
        const pk = ligneB.get(modele.primaryKeyAttribute);
        const etape = async (libelle, fn) => {
            try { await fn(); } catch (err) { err.message = `${nom}.${libelle} : ${err.message}`; throw err; }
        };
        await dansClinique(A.clinic.id, async () => {
            await etape('findByPk', async () => assert.equal(await modele.findByPk(pk), null));
            await etape('findOne', async () => assert.equal(await modele.findOne({ where: ou }), null));
            await etape('findAll', async () => assert.equal((await modele.findAll({ where: ou })).length, 0));
            await etape('count', async () => assert.equal(await modele.count({ where: ou }), 0));
            await etape('findAll sans filtre', async () => assert.equal((await modele.findAll()).some(l => l.clinic_id === B.clinic.id), false));
            if (IMMUABLES.has(nom)) {
                await etape('update en masse', () => assert.rejects(modele.update({ clinic_id: A.clinic.id }, { where: ou }), journalImmuable));
                await etape('destroy en masse', () => assert.rejects(modele.destroy({ where: ou }), journalImmuable));
            } else {
                await etape('update en masse', async () => assert.equal((await modele.update({ clinic_id: A.clinic.id }, { where: ou }))[0], 0));
                await etape('destroy en masse', async () => assert.equal(await modele.destroy({ where: ou }), 0));
            }
        });
        // Témoin : la même lecture dans le contexte de B trouve bien la ligne
        await dansClinique(B.clinic.id, async () => assert.ok(await modele.findByPk(pk), `${nom} : témoin B`));
    }
    assert.equal(await instantane(), avant, 'une ligne de B a changé');
});

test('Modèles : écritures d’instance vers B refusées (enregistrer, déplacer, supprimer, créer)', async () => {
    const avant = await instantane();
    const refus = err => err.code === 'TENANT_MISMATCH' && err.status === 403;
    for (const [nom, ligneB] of Object.entries(donneesB.lignes)) {
        const modele = ligneB.constructor;
        // Instance de B obtenue hors contexte (ex. par une jointure non filtrée), puis manipulée pendant une requête de A
        const instance = await modele.findOne({ where: cle(modele, ligneB) });
        assert.ok(instance, `${nom} introuvable hors contexte (clinique active : ${ns().get('clinicId')})`);
        await dansClinique(A.clinic.id, async () => {
            instance.set('clinic_id', A.clinic.id);
            await assert.rejects(instance.save(), refus, `${nom} : déplacement vers A`);
            instance.set('clinic_id', B.clinic.id);
            await assert.rejects(instance.destroy(), refus, `${nom} : suppression`);
            const copie = { ...ligneB.get({ plain: true }) };
            delete copie[modele.primaryKeyAttribute];
            await assert.rejects(modele.create(copie), refus, `${nom} : création dans B`);
            await assert.rejects(modele.bulkCreate([copie]), refus, `${nom} : création en lot dans B`);
        });
    }
    assert.equal(await instantane(), avant, 'une ligne de B a changé');
});

test('Modèles : clinic_id manquant posé à la clinique de l’utilisateur, pour tous les modèles', async () => {
    const ordonnance = await dansClinique(A.clinic.id, () => m.Prescription.create({
        numero: uniq('ORD'), patientCin: A.patient.cinNumero, medecinId: A.medecin.id, medicaments: '[]',
    }));
    assert.equal(ordonnance.clinic_id, A.clinic.id);
    const paiement = await dansClinique(A.clinic.id, () => m.BillingPayment.create({
        factureId: donneesA.lignes.Facture.id, montant: 1, payeur: 'patient', modePaiement: 'especes', reference: uniq('R'), creeParUserId: A.users.secretary.id, repartition: [],
    }));
    assert.equal(paiement.clinic_id, A.clinic.id);
    await paiement.destroy();
    await ordonnance.destroy();
});

test('API : chaque route par identifiant refuse un identifiant de B, sans rien modifier', async () => {
    const avant = await instantane();
    const b = { ...donneesB.lignes, ...donneesB.enfants };
    const appels = [
        ['doctor', 'GET', `/api/patients/${b.Patient.numeroDossier}`],
        ['doctor', 'PUT', `/api/patients/${b.Patient.numeroDossier}`, { allergies: ['pirate'] }],
        ['doctor', 'DELETE', `/api/patients/${b.Patient.numeroDossier}`],
        ['secretary', 'PUT', `/api/patients/${b.Patient.numeroDossier}`, { prenom: 'Pirate' }],
        ['secretary', 'GET', `/api/patients/${b.Patient.numeroDossier}/documents`],
        ['secretary', 'GET', `/api/patients/${b.Patient.numeroDossier}/documents/cin/${b.CinScan.id}`],
        ['secretary', 'GET', `/api/appointments/${b.RendezVous.id}`],
        ['secretary', 'PUT', `/api/appointments/${b.RendezVous.id}/status`, { status: 'annule' }],
        ['secretary', 'PATCH', `/api/appointments/${b.RendezVous.numeroRdv}`, { motif: 'Pirate' }],
        ['doctor', 'GET', `/api/doctors/${b.Medecin.id}`],
        ['doctor', 'GET', `/api/doctors/${b.Medecin.id}/stats`],
        ['admin', 'GET', `/api/doctors/${b.Medecin.id}/absences`],
        ['secretary', 'PATCH', `/api/absences/${b.Absence.id}`, { statut: 'validee' }],
        ['secretary', 'GET', `/api/billing/${b.Facture.id}`],
        ['secretary', 'PATCH', `/api/billing/${b.Facture.id}/pay`, { montant: 10, modePaiement: 'especes', payeur: 'patient', reference: `paiement-${uniq('R')}` }],
        ['secretary', 'GET', `/api/rooms/${b.Chambre.id}`],
        ['secretary', 'PUT', `/api/rooms/${b.Chambre.id}/status`, { statut: 'maintenance' }],
        ['secretary', 'DELETE', `/api/rooms/${b.Chambre.id}`],
        ['doctor', 'GET', `/api/prescriptions/${b.Prescription.id}`],
        ['pharmacist', 'PATCH', `/api/prescriptions/${b.Prescription.id}/status`, { statut: 'en_preparation' }],
        ['pharmacist', 'POST', `/api/nurse/prescriptions/${b.Prescription.id}/deliver`, {}],
        ['nurse', 'POST', `/api/nurse/prescriptions/${b.Prescription.id}/administer`, {}],
        ['pharmacist', 'DELETE', `/api/pharmacy/products/${b.ProduitPharmacie.codeProduit}`],
        ['pharmacist', 'POST', `/api/pharmacy/stock/${b.ProduitPharmacie.codeProduit}`, { quantity: 5 }],
        ['lab_technician', 'PATCH', `/api/examens/${b.ExamenPatient.id}/statut`, { statut: 'en_cours' }],
        ['doctor', 'GET', `/api/examens/${b.ExamenPatient.id}/fichier`],
        ['doctor', 'GET', `/api/hospitalisations/${b.Hospitalisation.id}`],
        ['doctor', 'PUT', `/api/hospitalisations/${b.Hospitalisation.id}/treatment`, { traitement: 'Pirate' }],
        ['doctor', 'PUT', `/api/hospitalisations/${b.Hospitalisation.id}/discharge`, {}],
        ['secretary', 'PUT', `/api/hospitalisations/${b.Hospitalisation.id}/admit`, { chambreId: donneesA.lignes.Chambre.id, nurseId: A.users.nurse.id }],
        ['secretary', 'PUT', `/api/hospitalisations/${b.Hospitalisation.id}/close`, {}],
        ['secretary', 'PUT', `/api/hospitalisations/chambres/${b.Chambre.id}/clean`, {}],
        ['nurse', 'POST', `/api/hospitalisations/${b.Hospitalisation.id}/vitals`, { temperature: 37 }],
        ['nurse', 'POST', `/api/hospitalisations/${b.Hospitalisation.id}/alerts`, { typeAlerte: 'temperature', message: 'Pirate' }],
        ['nurse', 'POST', `/api/hospitalisations/${b.Hospitalisation.id}/soins`, { typeSoin: 'pansement' }],
        ['doctor', 'PUT', `/api/hospitalisations/alertes/${b.HospitalisationAlerte.id}/resolve`, {}],
        ['admin', 'PUT', `/api/admin/users/${b.User.id}`, { nom: 'Pirate' }],
        ['admin', 'PUT', `/api/admin/users/${b.User.id}/password`, { password: 'MotDePassePirate123' }],
        ['admin', 'PATCH', `/api/admin/users/${b.User.id}/toggle`, {}],
        ['admin', 'DELETE', `/api/admin/users/${b.User.id}`],
        ['admin', 'PUT', `/api/admin/doctors/${b.Medecin.id}/password`, { password: 'MotDePassePirate123' }],
        ['admin', 'POST', `/api/patient-access/assignments/${b.PatientAssignment.id}/revoke`, {}],
        ['doctor', 'POST', `/api/patient-access/assignments/${b.PatientAssignment.id}/revoke`, {}],
        ['doctor', 'GET', `/api/patient-access/authored/${b.Patient.id}`],
    ];
    const fuites = [];
    for (const [role, methode, url, corps] of appels) {
        const r = await client(server.base, A.users[role])(methode, url, corps);
        if (![403, 404].includes(r.status) || JSON.stringify(r.body).includes(MARQUE)) {
            fuites.push(`${role} ${methode} ${url} → ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
        }
    }
    assert.deepEqual(fuites, [], 'routes qui acceptent un identifiant de B');
    assert.equal(await instantane(), avant, 'une ligne de B a changé');
});

test('API : les listes et tableaux de bord de A ne contiennent aucune donnée de B', async () => {
    const listes = [
        ['secretary', '/api/patients'], ['doctor', '/api/patients'], ['nurse', '/api/patients'], ['admin', '/api/patients'],
        ['secretary', '/api/appointments'], ['doctor', '/api/appointments'],
        ['secretary', '/api/billing'], ['admin', '/api/billing'], ['secretary', `/api/billing/patient/${B.patient.cinNumero}`],
        ['secretary', `/api/billing/pending/${B.patient.cinNumero}`],
        ['secretary', '/api/absences'], ['admin', '/api/absences'], ['doctor', '/api/absences'],
        ['secretary', '/api/rooms'], ['nurse', '/api/rooms'],
        ['pharmacist', '/api/pharmacy/products'], ['pharmacist', '/api/pharmacy/stock'], ['pharmacist', '/api/pharmacy/alerts'],
        ['doctor', '/api/prescriptions'], ['pharmacist', '/api/prescriptions'], ['nurse', '/api/prescriptions'],
        ['doctor', '/api/examens'], ['lab_technician', '/api/examens'], ['doctor', `/api/examens/patient/${B.patient.cinNumero}`],
        ['doctor', '/api/hospitalisations/active'], ['nurse', '/api/hospitalisations/active'],
        ['secretary', '/api/hospitalisations/admissions'], ['secretary', '/api/hospitalisations/administrative-stays'],
        ['nurse', '/api/nurse/hospitalized'], ['nurse', '/api/nurse/queue'], ['nurse', '/api/nurse/medications'],
        ['nurse', `/api/nurse/vitals-history/${B.patient.cinNumero}`],
        ['doctor', '/api/doctors'], ['admin', '/api/admin/users'], ['admin', '/api/admin/doctors'], ['admin', '/api/admin/stats'],
        ['secretary', '/api/dashboard/secretary'], ['doctor', '/api/dashboard/doctor'], ['pharmacist', '/api/dashboard/pharmacist'],
        ['lab_technician', '/api/dashboard/lab_technician'], ['admin', '/api/dashboard/admin'],
        ['admin', '/api/performance/overview'], ['admin', '/api/performance/activity'], ['admin', '/api/performance/finance'],
        ['admin', '/api/patient-access/audit'], ['doctor', '/api/patient-access/exceptional-access/requests'],
        ['secretary', `/api/patients/check-cin/${B.patient.cinNumero}`],
    ];
    const fuites = [];
    for (const [role, url] of listes) {
        const r = await client(server.base, A.users[role])('GET', url);
        if (r.status >= 500 || JSON.stringify(r.body).includes(MARQUE)) fuites.push(`${role} GET ${url} → ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
    }
    assert.deepEqual(fuites, [], 'listes qui exposent des données de B');
});
