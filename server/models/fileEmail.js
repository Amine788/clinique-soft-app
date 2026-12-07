import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

// ============================================================
// FILE D'ENVOI DES E-MAILS (services/fileEmails.js)
// Chaque e-mail sortant passe par cette table : les plafonds d'envoi par heure et par jour se comptent ici,
// et ce qui dépasse le plafond attend son tour, par ordre de priorité.
// Le contenu (destinataire compris) est effacé dès que l'e-mail est parti ou abandonné : seule reste la
// trace nécessaire au comptage (catégorie, dates, statut). Les lignes terminées sont purgées après 30 jours.
// Pas de colonne clinic_id : le comptage est global à la plateforme, jamais limité à une clinique.
// ============================================================
export const FileEmail = sequelize.define('FileEmail', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    // 1 = compte (activation, mot de passe, invitation), 2 = interne, 3 = patient
    priorite: { type: DataTypes.TINYINT, allowNull: false },
    categorie: { type: DataTypes.STRING(20), allowNull: false },
    // JSON { from, to, replyTo, subject, html } ; NULL une fois l'e-mail parti ou abandonné
    message: { type: DataTypes.TEXT('long'), allowNull: true },
    statut: { type: DataTypes.ENUM('en_attente', 'en_cours', 'envoye', 'abandonne'), allowNull: false, defaultValue: 'en_attente' },
    tentatives: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    prochainEssai: { type: DataTypes.DATE, allowNull: true, field: 'prochain_essai' },
    // Au-delà, l'e-mail n'a plus de sens (rappel d'un rendez-vous passé) : abandonné sans envoi
    expireLe: { type: DataTypes.DATE, allowNull: true, field: 'expire_le' },
    reserveLe: { type: DataTypes.DATE, allowNull: true, field: 'reserve_le' },
    envoyeLe: { type: DataTypes.DATE, allowNull: true, field: 'envoye_le' },
    // Code d'erreur seulement (EMAIL_TIMEOUT…), jamais le détail du fournisseur
    derniereErreur: { type: DataTypes.STRING(60), allowNull: true, field: 'derniere_erreur' },
}, {
    tableName: 'file_emails',
    indexes: [
        { name: 'idx_file_emails_a_traiter', fields: ['statut', 'priorite', 'id'] },
        { name: 'idx_file_emails_envoye_le', fields: ['envoye_le'] },
    ],
});
