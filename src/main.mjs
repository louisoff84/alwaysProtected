import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Db } from './db.mjs';
import { Ai } from './ai.mjs';
import { Monitor } from './monitor.mjs';
import { createApp } from './http.mjs';

const dir = process.env.DATA_DIR ?? 'data';
const port = Number(process.env.PORT ?? 8420);
const host = process.env.HOST ?? '0.0.0.0';

process.umask(0o077);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const db = new Db(join(dir, 'alwaysprotected.db'));

if (process.argv[2] === 'reset-password') {
  db.run("DELETE FROM settings WHERE key='admin'");
  db.run('DELETE FROM sessions');
  db.close();
  console.log('Mot de passe effacé. Redémarrez le serveur : un nouveau code de démarrage sera affiché.');
} else {
  const ai = new Ai(db, process.env.OPENROUTER_URL ? { base: process.env.OPENROUTER_URL } : {});
  const monitor = new Monitor(db, ai);
  const server = createApp({ db, monitor, ai });
  server.on('error', (e) => { console.error(e.message); process.exit(1); });
  server.listen(port, host, () => {
    console.log(`alwaysProtected écoute sur http://${host}:${port}`);
    if (server.setupCode()) console.log(`Première configuration. Code de démarrage : ${server.setupCode()}`);
    monitor.start();
  });
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { monitor.stop(); server.close(); server.closeAllConnections(); db.close(); process.exit(0); });
}
