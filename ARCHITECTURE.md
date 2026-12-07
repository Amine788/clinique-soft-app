# Architecture du Projet : ClinicSoft (SaaS Multi-Tenant)

Ce document décrit l'architecture technique globale du projet **ClinicSoft**, un logiciel B2B en mode SaaS destiné à la gestion des cliniques médicales.

---

## 1. Stack Technique

Le projet repose sur une architecture moderne de type **MERN/PERN** (avec MySQL/PostgreSQL) :

### Frontend (Interface Utilisateur)
- **Framework** : React.js (via Vite)
- **Styling** : Tailwind CSS
- **État Global** : Zustand
- **Routage** : React Router DOM
- **Graphiques** : Recharts
- **Génération de PDF** : jsPDF & jsPDF-AutoTable

### Backend (Serveur API)
- **Environnement** : Node.js
- **Framework Web** : Express.js
- **ORM** : Sequelize (Compatible MySQL & PostgreSQL)
- **Base de données** : MySQL (par défaut en local)
- **Temps Réel** : Socket.io
- **Authentification** : JWT (JSON Web Tokens) & bcryptjs

---

## 2. Architecture Multi-Tenant (Isolation des Données)

C'est le cœur du système SaaS. Plutôt que d'avoir une base de données distincte par clinique (ce qui est coûteux et difficile à maintenir), **toutes les cliniques partagent la même base de données (Isolation Logique)**.

### Comment ça marche ?
L'isolation repose sur **deux niveaux** : un filtre explicite dans chaque route, et un filet automatique
dans l'ORM qui rattrape un filtre oublié. Aucun des deux ne suffit seul.

1. **La clé `clinic_id`** : les tables de données d'une clinique portent une colonne `clinic_id`
   (`users`, `patients`, `medecins`, `rendez_vous`, `factures`, `prescriptions`, `billing_payments`, accès et journal d'accès…).
2. **Le contexte de requête (`cls-hooked`)** : `authenticateJWT` relit en base la clinique de l'utilisateur
   (jamais celle du jeton seul) et la place dans le contexte de la requête (`namespace.run`).
3. **Filtre explicite dans les routes (obligatoire)** : chaque route filtre par la clinique de l'utilisateur,
   avec `inClinic` / `byIdInClinic` (`server/services/tenant.js`), `accessQuery` / `scopedByPk` / `updateScoped`
   (`server/services/patientAccess.js`, qui ajoute aussi `clinic_id` aux `include` qui le portent) ou un
   `clinic_id: req.user.clinic_id` littéral.
4. **Filet automatique (`server/config/database.js`)**, posé sur **chaque modèle qui porte `clinic_id`**, pendant
   la requête d'un utilisateur de clinique :
   - lectures (`find*`), comptages, `Model.update` et `Model.destroy` en masse : la condition `clinic_id = X`
     est **ajoutée** (ET) au filtre de la route ; au pire le résultat est vide ;
   - création : `clinic_id` manquant posé à la clinique de l'utilisateur ;
   - création, enregistrement ou suppression d'une **instance** d'une autre clinique, ou déplacement d'une ligne
     vers une autre clinique : refusés (erreur 403 `TENANT_MISMATCH`).
5. **Ce que le filet ne couvre pas** (d'où le filtre explicite) :
   - les modèles **sans** `clinic_id` : absences (`absences_medecins`), lignes de facture, soins, constantes et
     alertes d'hospitalisation, dossier médical. On ne les atteint que **par leur parent filtré** (médecin, facture,
     hospitalisation, patient de la clinique), jamais par leur seul identifiant ;
   - les modèles joints par `include` (sauf via `accessQuery`), les agrégats (`sum`, `max`…), le SQL brut ;
   - le code sans contexte de clinique : super-administrateur, connexion, tâches planifiées (rappels, purges,
     file d'e-mails), qui lisent volontairement toutes les cliniques.
6. **Exception explicite** : `{ toutesCliniques: true }` pour les contrôles d'unicité globale (e-mail, matricule).

### Preuve par les tests
`server/tests/isolation.test.js` établit la liste des modèles portant `clinic_id` **depuis Sequelize** (un nouveau
modèle sans test fait échouer la suite) et vérifie, pour un utilisateur de la clinique A face aux données de B :
lecture, comptage, modification et suppression en masse, enregistrement, déplacement, suppression et création
d'instance ; puis chaque route par identifiant (403/404, aucune ligne de B modifiée) et chaque liste ou tableau
de bord (aucune donnée de B dans la réponse), y compris pour les modèles sans `clinic_id`.
`server/tests/cloisonnement.test.js` couvre les cas particuliers (même CIN dans deux cliniques).

---

## 3. Structure des Dossiers

Le projet est divisé en deux parties (Monorepo) :

```text
📦 clininique 1
 ┣ 📂 src/                  # 💻 FRONTEND (React)
 ┃ ┣ 📂 components/         # Composants réutilisables (Boutons, Modales...)
 ┃ ┣ 📂 pages/              # Vues complètes (Dashboard, Patients, Planning...)
 ┃ ┣ 📂 store/              # Gestion d'état global (Zustand)
 ┃ ┣ 📂 lib/                # Fonctions utilitaires (API, Formatage...)
 ┃ ┗ 📜 App.jsx             # Point d'entrée des routes React
 ┃
 ┣ 📂 server/               # ⚙️ BACKEND (Node.js)
 ┃ ┣ 📂 config/             # Configuration (Ex: database.js avec cls-hooked)
 ┃ ┣ 📂 middleware/         # Middlewares (Ex: auth.js pour vérifier le JWT)
 ┃ ┣ 📂 models/             # Schémas de DB Sequelize (Patient, User, Clinic...)
 ┃ ┣ 📂 routes/             # Contrôleurs de l'API REST (Ex: patients.js)
 ┃ ┣ 📂 services/           # Services externes (Email, Rappels CRON, IA...)
 ┃ ┣ 📂 socket/             # Gestion du temps réel via Socket.io
 ┃ ┗ 📜 index.js            # Point d'entrée du serveur Express
 ┃
 ┣ 📜 package.json          # Dépendances racine (Frontend)
 ┗ 📜 ARCHITECTURE.md       # Ce fichier
```

---

## 4. Sécurité, Rôles et Permissions (RBAC)

Le système utilise une sécurité basée sur les rôles (Role Based Access Control). Chaque utilisateur au sein d'une clinique a un rôle strict qui définit ce qu'il peut voir et faire.

Voici les **5 rôles principaux** configurés dans le projet :

### 👑 1. Administrateur (`admin`)
*Le Directeur ou le Gérant de la clinique.*
- **Droits complets** sur la configuration de la clinique (Nom, ICE, Logo, etc.).
- **Gestion du personnel** : Seul l'admin peut créer, inviter (par email), modifier ou désactiver les comptes des médecins, secrétaires, pharmaciens et techniciens.
- **Vision Globale** : Accès au tableau de bord financier, statistiques de performance, et vue globale sur l'activité de la clinique.

### 🩺 2. Médecin (`doctor`)
*Le Praticien de santé.*
- Possède un **profil spécialisé** (Spécialité, Numéro d'Ordre, Salle de consultation).
- **Dossier Médical** : Accès complet pour consulter l'historique des patients, créer des consultations, ajouter des notes médicales.
- **Ordonnances & Examens** : Peut générer et imprimer des ordonnances, et prescrire des examens (Laboratoire/Radiologie).
- **Agenda** : Gère ses propres rendez-vous et voit qui est en salle d'attente pour lui.

### 📋 3. Secrétaire / Réceptionniste (`secretary`)
*L'Accueil et la Gestion Administrative.*
- **Gestion des Patients** : Crée les nouveaux dossiers patients, scanne/importe les pièces d'identité (CIN).
- **Agenda Global** : Peut voir et gérer les agendas de *tous* les médecins de la clinique (prise de RDV, annulation).
- **Salle d'Attente** : Gère le pointage (arrivée/départ) des patients pour organiser la file d'attente en temps réel.
- **Facturation** : Génère les factures pour les consultations et encaisse les paiements.

### 💊 4. Pharmacien (`pharmacist`)
*Le Responsable de la Pharmacie Interne.*
- **Gestion des Stocks** : Ajoute, modifie et gère l'inventaire des médicaments de la clinique.
- **Délivrance** : A accès aux ordonnances validées par les médecins pour distribuer les médicaments aux patients avant leur sortie.

### 🔬 5. Technicien de Laboratoire / Radiologie (`lab_technician`)
*Le Spécialiste des Analyses.*
- **Traitement des Examens** : Reçoit les demandes d'examens (prises de sang, radios) prescrites par les médecins.
- **Résultats** : Saisit les résultats et upload les fichiers (PDF/Images des radios) directement dans le dossier médical du patient, qui seront instantanément visibles par le médecin.

> **Sécurisation Technique** : Les routes de l'API sont bloquées en utilisant le middleware `authorizeRole(...)`. Par exemple, si une Secrétaire tente d'accéder à la route `/api/admin/users`, le serveur rejettera la requête avec une erreur `403 Forbidden` avant même de lire la base de données.

## 5. Fonctionnalités Avancées

- **Temps réel** : Grâce à `Socket.io`, lorsqu'une secrétaire ajoute un patient en salle d'attente, le médecin voit son tableau de bord se mettre à jour instantanément sans rafraîchir la page.
- **Jobs Automatisés** : une vérification horaire envoie les rappels de rendez-vous de la veille, à partir de 9 h (heure de la clinique).
- **E-mails et plafonds d'envoi** : tout e-mail passe par une file (`file_emails`, `server/services/fileEmails.js`).
  - Plafonds `SMTP_MAX_PAR_HEURE` et `SMTP_MAX_PAR_JOUR`, sur fenêtres glissantes.
  - Ordre d'envoi : e-mails de compte (activation, mot de passe, invitation), puis notifications internes, puis e-mails aux patients.
  - Une réserve (`SMTP_RESERVE_COMPTES_POURCENT`) est interdite aux e-mails patients, pour qu'un lien d'activation puisse toujours partir.
  - Au-delà du plafond, les e-mails attendent la fenêtre suivante et `ADMIN_NOTIFICATION_EMAIL` est alerté, au plus une fois par heure.
  - Un rappel qui n'a pas pu partir avant l'heure du rendez-vous est abandonné.
  - Le contenu de chaque e-mail est effacé dès son envoi ou son abandon, et les lignes sont purgées après 30 jours.
- **Secrets propres à NextClinic** : `JWT_SECRET`, compte d'envoi et domaine ne sont jamais partagés avec un autre produit. En production, l'API refuse de démarrer si `JWT_SECRET` est absent, connu ou fait moins de 32 caractères (`server/config/secrets.js`).
- **Stockage de fichiers** : Les profils, les scanners (CIN) et autres fichiers sont stockés en local dans le dossier `/server/uploads/` et servis de manière statique par Express.
