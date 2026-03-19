const express = require('express');
const { WebSocketServer } = require('ws');
const Database = require('better-sqlite3');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const http = require('http');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

app.use(cors());
app.use(express.json());

// ─── BASE DE DONNÉES ───────────────────────────────
const db = new Database(path.join(__dirname, 'tresorerie.db'));

db.exec(`
  CREATE TABLE IF NOT EXISTS demandes (
    id TEXT PRIMARY KEY,
    nom_utilisateur TEXT NOT NULL,
    nom_pc TEXT NOT NULL,
    code_base INTEGER NOT NULL,
    code_valide INTEGER,
    statut TEXT DEFAULT 'en_attente',
    date_demande TEXT NOT NULL,
    date_traitement TEXT
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    demande_id TEXT NOT NULL,
    nom_utilisateur TEXT NOT NULL,
    nom_pc TEXT NOT NULL,
    date_creation TEXT NOT NULL,
    FOREIGN KEY (demande_id) REFERENCES demandes(id)
  );
`);

// ─── WEBSOCKET ─────────────────────────────────────
const clients = new Map(); // role -> Set of ws

wss.on('connection', (ws) => {
  ws.role = null;
  ws.on('message', (msg) => {
    try {
      const data = JSON.parse(msg);
      if (data.type === 'register') {
        ws.role = data.role; // 'admin' ou 'user'
        if (!clients.has(ws.role)) clients.set(ws.role, new Set());
        clients.get(ws.role).add(ws);
      }
    } catch(e) {}
  });
  ws.on('close', () => {
    if (ws.role && clients.has(ws.role)) {
      clients.get(ws.role).delete(ws);
    }
  });
});

function broadcast(role, data) {
  const set = clients.get(role);
  if (!set) return;
  const msg = JSON.stringify(data);
  set.forEach(ws => { if (ws.readyState === 1) ws.send(msg); });
}

// ─── FORMULE SECRÈTE ───────────────────────────────
// Code validé = (codeBase * 7 + année_courante) % 9000 + 1000
// Toujours un nombre à 4 chiffres
function calculerCodeValide(codeBase) {
  const annee = new Date().getFullYear();
  return ((codeBase * 7 + annee) % 9000) + 1000;
}

// ─── API ───────────────────────────────────────────

// Nouvelle demande d'accès
app.post('/api/demandes', (req, res) => {
  const { nom_utilisateur, nom_pc } = req.body;
  if (!nom_utilisateur || !nom_pc) return res.status(400).json({ error: 'Champs manquants' });

  // Vérifier si ce PC a déjà une session approuvée
  const session = db.prepare('SELECT * FROM sessions WHERE nom_pc = ?').get(nom_pc);
  if (session) return res.status(409).json({ error: 'PC déjà enregistré', session_id: session.id });

  // Vérifier si une demande est déjà en attente pour ce PC
  const existing = db.prepare("SELECT * FROM demandes WHERE nom_pc = ? AND statut = 'en_attente'").get(nom_pc);
  if (existing) return res.json({ id: existing.id, code_base: existing.code_base, statut: 'en_attente' });

  const id = uuidv4();
  const code_base = Math.floor(1000 + Math.random() * 9000); // 4 chiffres
  const date_demande = new Date().toISOString();

  db.prepare('INSERT INTO demandes (id, nom_utilisateur, nom_pc, code_base, statut, date_demande) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, nom_utilisateur, nom_pc, code_base, 'en_attente', date_demande);

  // Notifier l'admin
  broadcast('admin', {
    type: 'nouvelle_demande',
    demande: { id, nom_utilisateur, nom_pc, code_base, statut: 'en_attente', date_demande }
  });

  res.json({ id, code_base, statut: 'en_attente' });
});

// Vérifier statut d'une demande
app.get('/api/demandes/:id/statut', (req, res) => {
  const demande = db.prepare('SELECT * FROM demandes WHERE id = ?').get(req.params.id);
  if (!demande) return res.status(404).json({ error: 'Demande introuvable' });
  res.json({ statut: demande.statut, code_valide: demande.code_valide });
});

// Valider une demande (admin)
app.post('/api/demandes/:id/valider', (req, res) => {
  const { admin_secret } = req.body;
  if (admin_secret !== process.env.ADMIN_SECRET && admin_secret !== 'tresorerie-admin-2024') {
    return res.status(403).json({ error: 'Non autorisé' });
  }
  const demande = db.prepare('SELECT * FROM demandes WHERE id = ?').get(req.params.id);
  if (!demande) return res.status(404).json({ error: 'Demande introuvable' });

  const code_valide = calculerCodeValide(demande.code_base);
  const date_traitement = new Date().toISOString();

  db.prepare("UPDATE demandes SET statut = 'approuve', code_valide = ?, date_traitement = ? WHERE id = ?")
    .run(code_valide, date_traitement, demande.id);

  // Créer la session
  const session_id = uuidv4();
  db.prepare('INSERT INTO sessions (id, demande_id, nom_utilisateur, nom_pc, date_creation) VALUES (?, ?, ?, ?, ?)')
    .run(session_id, demande.id, demande.nom_utilisateur, demande.nom_pc, date_traitement);

  // Notifier l'utilisateur
  broadcast('user', {
    type: 'demande_approuvee',
    demande_id: demande.id,
    nom_pc: demande.nom_pc
  });

  res.json({ success: true, code_valide, session_id });
});

// Refuser une demande (admin)
app.post('/api/demandes/:id/refuser', (req, res) => {
  const { admin_secret } = req.body;
  if (admin_secret !== process.env.ADMIN_SECRET && admin_secret !== 'tresorerie-admin-2024') {
    return res.status(403).json({ error: 'Non autorisé' });
  }
  db.prepare("UPDATE demandes SET statut = 'refuse', date_traitement = ? WHERE id = ?")
    .run(new Date().toISOString(), req.params.id);

  const demande = db.prepare('SELECT * FROM demandes WHERE id = ?').get(req.params.id);
  broadcast('user', { type: 'demande_refusee', demande_id: req.params.id, nom_pc: demande?.nom_pc });

  res.json({ success: true });
});

// Vérifier un code saisi par l'utilisateur
app.post('/api/verifier-code', (req, res) => {
  const { demande_id, code_saisi, nom_pc } = req.body;
  const demande = db.prepare("SELECT * FROM demandes WHERE id = ? AND statut = 'approuve'").get(demande_id);
  if (!demande) return res.status(404).json({ error: 'Demande non approuvée' });

  const code_valide = calculerCodeValide(demande.code_base);
  if (parseInt(code_saisi) !== code_valide) {
    return res.status(401).json({ error: 'Code incorrect' });
  }

  const session = db.prepare('SELECT * FROM sessions WHERE demande_id = ?').get(demande_id);
  res.json({ success: true, session_id: session?.id });
});

// Vérifier session existante
app.post('/api/verifier-session', (req, res) => {
  const { session_id, nom_pc } = req.body;
  const session = db.prepare('SELECT * FROM sessions WHERE id = ? AND nom_pc = ?').get(session_id, nom_pc);
  if (!session) return res.status(401).json({ error: 'Session invalide' });
  res.json({ valid: true, nom_utilisateur: session.nom_utilisateur });
});

// Liste toutes les demandes (admin)
app.get('/api/admin/demandes', (req, res) => {
  const { admin_secret } = req.query;
  if (admin_secret !== process.env.ADMIN_SECRET && admin_secret !== 'tresorerie-admin-2024') {
    return res.status(403).json({ error: 'Non autorisé' });
  }
  const demandes = db.prepare('SELECT * FROM demandes ORDER BY date_demande DESC').all();
  res.json(demandes);
});

// Liste toutes les sessions (admin)
app.get('/api/admin/sessions', (req, res) => {
  const { admin_secret } = req.query;
  if (admin_secret !== process.env.ADMIN_SECRET && admin_secret !== 'tresorerie-admin-2024') {
    return res.status(403).json({ error: 'Non autorisé' });
  }
  const sessions = db.prepare('SELECT * FROM sessions ORDER BY date_creation DESC').all();
  res.json(sessions);
});

// Révoquer une session (admin)
app.delete('/api/admin/sessions/:id', (req, res) => {
  const { admin_secret } = req.body;
  if (admin_secret !== process.env.ADMIN_SECRET && admin_secret !== 'tresorerie-admin-2024') {
    return res.status(403).json({ error: 'Non autorisé' });
  }
  db.prepare('DELETE FROM sessions WHERE id = ?').run(req.params.id);
  db.prepare("UPDATE demandes SET statut = 'revoque' WHERE id = (SELECT demande_id FROM sessions WHERE id = ?)").run(req.params.id);
  res.json({ success: true });
});

// Calcul du code validé (admin app)
app.post('/api/admin/calculer-code', (req, res) => {
  const { admin_secret, code_base } = req.body;
  if (admin_secret !== process.env.ADMIN_SECRET && admin_secret !== 'tresorerie-admin-2024') {
    return res.status(403).json({ error: 'Non autorisé' });
  }
  const code_valide = calculerCodeValide(parseInt(code_base));
  res.json({ code_valide });
});

// Health check pour Render
app.get('/', (req, res) => res.json({ status: 'ok', app: 'Trésorerie Server' }));

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Serveur démarré sur le port ${PORT}`));
