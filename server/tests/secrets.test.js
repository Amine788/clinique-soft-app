// Secret JWT : lu dans l'environnement uniquement, sans valeur par défaut ; en production, le démarrage
// échoue s'il est absent, connu ou faible. Le refus au démarrage du vrai serveur est couvert par divers.test.js (E4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { secretJwt, faiblesseSecret, LONGUEUR_MIN_SECRET } from '../config/secrets.js';

const fort = 'f3a9c1d7e5b2468a0c9e7d5b3a1f8e6c4d2b0a9e7c5f3d1b';
const silencieux = { avertir: () => {} };

test('Secret JWT : absent ou « change-me » refusé dans tous les environnements', () => {
    for (const NODE_ENV of ['production', 'development', 'test']) {
        for (const JWT_SECRET of [undefined, '', 'change-me']) {
            assert.throws(() => secretJwt({ NODE_ENV, JWT_SECRET }, silencieux), /JWT_SECRET manquant ou faible/, `${NODE_ENV} / ${JWT_SECRET}`);
        }
    }
});

test('Secret JWT : en production, un secret court, connu ou répétitif bloque le démarrage', () => {
    const faibles = ['secret', 'jwt-secret', 'x'.repeat(LONGUEUR_MIN_SECRET - 1), 'ab'.repeat(40), 'clinicsoft-tests-secret'];
    for (const JWT_SECRET of faibles) {
        assert.throws(() => secretJwt({ NODE_ENV: 'production', JWT_SECRET }, silencieux), /JWT_SECRET manquant ou faible/, JWT_SECRET);
    }
    assert.equal(secretJwt({ NODE_ENV: 'production', JWT_SECRET: fort }, silencieux), fort);
});

test('Secret JWT : hors production, un secret court est signalé sans bloquer le développement', () => {
    const avertissements = [];
    assert.equal(secretJwt({ NODE_ENV: 'development', JWT_SECRET: 'abc123' }, { avertir: m => avertissements.push(m) }), 'abc123');
    assert.equal(avertissements.length, 1);
    assert.match(avertissements[0], /hors production seulement/);
    assert.ok(!avertissements[0].includes('abc123'), 'le secret lui-même n’apparaît jamais dans le journal');
});

test('Secret JWT : critères de faiblesse', () => {
    assert.equal(faiblesseSecret(fort), null);
    assert.match(faiblesseSecret('a'.repeat(64)), /aléatoire/);
    assert.match(faiblesseSecret('CHANGEME'), /exemple/);
});
