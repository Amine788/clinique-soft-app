// Point d'entrée unique des modèles : un fichier par modèle, les relations dans associations.js.
// L'ordre des imports est celui de la définition historique des tables.
import sequelize from '../config/database.js';
import { Clinic } from './clinic.js';
import { User } from './user.js';
import { Patient } from './patient.js';
import { CinScan } from './cinScan.js';
import { DossierMedical } from './dossierMedical.js';
import { Medecin } from './medecin.js';
import { RendezVous } from './rendezVous.js';
import { Pointage } from './pointage.js';
import { Chambre } from './chambre.js';
import { Hospitalisation } from './hospitalisation.js';
import { HospitalisationSoin } from './hospitalisationSoin.js';
import { HospitalisationVital } from './hospitalisationVital.js';
import { HospitalisationAlerte } from './hospitalisationAlerte.js';
import { ProduitPharmacie } from './produitPharmacie.js';
import { ExamenCatalog } from './examenCatalog.js';
import { ExamenPatient } from './examenPatient.js';
import { Facture } from './facture.js';
import { LigneFacture } from './ligneFacture.js';
import { Absence } from './absence.js';
import { SessionRevoquee } from './sessionRevoquee.js';
import './associations.js';
import { BillingPayment } from './billingPayment.js';
import { FileEmail } from './fileEmail.js';

// Le filet multi-clinique (lectures, comptages, écritures, clinique par défaut à la création) est posé
// modèle par modèle dans config/database.js, sur tout modèle qui porte clinic_id.

export {
    Clinic, User, Patient, CinScan, DossierMedical, Medecin,
    RendezVous, Pointage, Chambre, ProduitPharmacie, ExamenCatalog, ExamenPatient,
    Facture, LigneFacture, Absence,
    Hospitalisation, HospitalisationSoin, HospitalisationVital, HospitalisationAlerte,
    SessionRevoquee, BillingPayment, FileEmail
};
export default sequelize;