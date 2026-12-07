// Filtre explicite par clinique. Le filet de config/database.js limite déjà les lectures, comptages et écritures
// des modèles qui portent clinic_id, mais il ne couvre ni les modèles joints par include, ni les agrégats, ni les
// modèles sans clinic_id (absences, lignes de facture, soins, constantes, alertes, dossier médical), ni le
// code exécuté hors du contexte de la requête : ces cas passent par ce filtre explicite, sur le parent.
// Sans clinique (compte de plateforme), la requête est refusée (403) : jamais de lecture « toutes cliniques ».
export const inClinic = (req, where = {}) => {
    if (!req.user?.clinic_id) throw Object.assign(new Error('Clinique requise'), { status: 403 });
    return { ...where, clinic_id: req.user.clinic_id };
};

export const byIdInClinic = req => ({ where: inClinic(req, { id: req.params.id }) });
