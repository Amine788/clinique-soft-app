import { Sequelize, Op } from 'sequelize';
import cls from 'cls-hooked';

const namespace = cls.createNamespace('clinicsoft-tenant');
Sequelize.useCLS(namespace);

const sequelize = process.env.DATABASE_URL 
    ? new Sequelize(process.env.DATABASE_URL, {
        dialect: 'postgres',
        dialectOptions: {
            ssl: {
                require: true,
                rejectUnauthorized: false // Indispensable pour se connecter à Neon
            }
        },
        logging: false
    })
    : new Sequelize(
          process.env.DB_NAME || 'clinicsoft_db',
          process.env.DB_USER || 'root',
          process.env.DB_PASSWORD || '',
          {
              host: process.env.DB_HOST || 'localhost',
              port: parseInt(process.env.DB_PORT) || 3306,
              dialect: 'mysql',
              charset: 'utf8mb4',
              logging: false,
              pool: {
                  max: 10,
                  min: 2,
                  acquire: 30000,
                  idle: 10000,
              },
              define: {
                  timestamps: true,
                  underscored: true,
                  charset: 'utf8mb4',
                  collate: 'utf8mb4_unicode_ci',
              }
          }
      );

// ============================================================
// FILET MULTI-CLINIQUE — en plus des filtres explicites des routes (inClinic, accessQuery)
// Pendant la requête d'un utilisateur de clinique (clinique posée par authenticateJWT), sur tout modèle qui
// porte clinic_id, même si une route oublie son filtre :
//   - lectures, comptages, écritures en masse (Model.update / Model.destroy) : limités à sa clinique.
//     La condition est AJOUTÉE (ET) au filtre de la route, jamais substituée : au pire, le résultat est vide ;
//   - création : clinic_id manquant posé à la clinique de l'utilisateur ;
//   - création, enregistrement (save/update d'instance) ou suppression d'instance dans une AUTRE clinique,
//     ou déplacement d'une ligne vers une autre clinique : refusés (erreur 403 TENANT_MISMATCH).
// Limites : rien n'est ajouté sans clinique (super-admin, connexion, tâches automatiques), ni sur les modèles
// sans colonne clinic_id (absences, lignes de facture, soins, constantes, alertes, dossier médical), ni sur les
// modèles joints par include, ni sur les agrégats (sum, max…), ni sur les requêtes SQL brutes.
// Ces cas passent par un filtre explicite : le parent filtré par clinique (services/tenant.js, accessQuery).
// Exception explicite : { toutesCliniques: true } pour les contrôles d'unicité globale (e-mail, matricule).
// Couverture vérifiée par tests/isolation.test.js.
// ============================================================
const limiterALaClinique = (options) => {
    const clinicId = namespace.get('clinicId');
    if (!clinicId || options.toutesCliniques) return;
    options.where = options.where ? { [Op.and]: [options.where, { clinic_id: clinicId }] } : { clinic_id: clinicId };
};

const autreClinique = (valeur, clinicId) => valeur !== null && valeur !== undefined && Number(valeur) !== Number(clinicId);
const refusClinique = (modele) => Object.assign(
    new Error(`Écriture refusée : ${modele} appartient à une autre clinique`),
    { status: 403, code: 'TENANT_MISMATCH' },
);

const poserCliniqueParDefaut = (instance) => {
    const clinicId = namespace.get('clinicId');
    if (clinicId && instance.isNewRecord && (instance.clinic_id === null || instance.clinic_id === undefined)) {
        instance.clinic_id = clinicId;
    }
};

const verifierInstance = (instance) => {
    const clinicId = namespace.get('clinicId');
    if (!clinicId) return;
    // Clinique d'origine de la ligne (avant modification) et clinique demandée
    const origine = instance.isNewRecord ? instance.clinic_id : instance.previous('clinic_id');
    if (autreClinique(origine, clinicId) || autreClinique(instance.clinic_id, clinicId)) {
        throw refusClinique(instance.constructor.name);
    }
};

sequelize.addHook('afterDefine', (model) => {
    if (!model.rawAttributes.clinic_id) return;
    for (const hook of ['beforeFind', 'beforeCount', 'beforeBulkUpdate', 'beforeBulkDestroy']) {
        model.addHook(hook, 'filetClinique', limiterALaClinique);
    }
    model.addHook('beforeValidate', 'filetCliniqueCreation', poserCliniqueParDefaut);
    for (const hook of ['beforeCreate', 'beforeUpdate', 'beforeDestroy']) {
        model.addHook(hook, 'filetCliniqueInstance', verifierInstance);
    }
    model.addHook('beforeBulkCreate', 'filetCliniqueCreation', (instances) => {
        for (const instance of instances) { poserCliniqueParDefaut(instance); verifierInstance(instance); }
    });
});

export default sequelize;
