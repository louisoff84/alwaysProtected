# alwaysProtected

Surveillance légère de serveurs Linux, conteneurs Docker, Proxmox et sites web, pensée pour tourner sur un Raspberry Pi.

- **Site web** : toute la configuration, l'état, les alertes et les résumés.
- **Application Android** : alertes en direct, résumé quotidien, approbation des réparations.
- **IA (OpenRouter)** : rédige le résumé quotidien, analyse les alertes et propose une réparation.

```
 machines surveillées                Raspberry Pi                      vous
┌────────────────────┐   HTTPS   ┌──────────────────┐   HTTPS   ┌───────────────┐
│ agent (1 fichier)  │ ────────► │ serveur + SQLite │ ◄──────── │ appli Android │
└────────────────────┘ Cloudflare│ sites, Proxmox   │ Cloudflare│ site web      │
                         Tunnel  └────────┬─────────┘   Tunnel  └───────────────┘
                                          └──► OpenRouter
```

## 1. Installer le serveur en une commande

Fonctionne sur un Raspberry Pi (2 v1.2, 3, 4, 5, Zero 2) et sur une VM ou un VPS x64 ou ARM64, avec un Linux à systemd. Testé automatiquement sur des VM Ubuntu 24.04 x64 et ARM64. Les Pi 1 et Zero d'origine ne sont pas pris en charge par Node.js 22.

Le dépôt est privé : créez d'abord un jeton sur github.com/settings/personal-access-tokens, limité à ce dépôt, avec le seul droit **Contents : Read-only**. Puis, en remplaçant `JETON` :

```bash
T=JETON; curl -fsSL -H "Authorization: Bearer $T" -H "Accept: application/vnd.github.raw" https://api.github.com/repos/louisoff84/alwaysProtected/contents/install.sh | sudo GITHUB_TOKEN="$T" bash
```

Si le dépôt devient public, aucun jeton n'est nécessaire :

```bash
curl -fsSL https://raw.githubusercontent.com/louisoff84/alwaysProtected/HEAD/install.sh | sudo bash
```

Le script vérifie l'archive, installe Node.js 22 à part si besoin, crée le service `alwaysprotected` et affiche un **code de démarrage**. **Relancez la même commande pour mettre à jour.** Les données restent dans `/var/lib/alwaysprotected`.

## 2. Créer le tunnel Cloudflare

Il faut un nom de domaine géré par Cloudflare. Sur une VM exposée à Internet, faites-le dès l'installation : sans tunnel, le port 8420 est ouvert et non chiffré.

1. Dans le tableau de bord Cloudflare Zero Trust, créez un tunnel de type *Cloudflared* et copiez son jeton (la longue suite de caractères de la commande affichée).
2. Ajoutez une adresse publique, par exemple `monitoring.votredomaine.fr`, vers le service `http://localhost:8420`.
3. Relancez la commande d'installation en remplaçant le `bash` final par `bash -s -- --tunnel JETON_CLOUDFLARE`. Elle installe cloudflared et réserve le port 8420 à la machine elle-même.

Ne placez pas Cloudflare Access devant cette adresse : il bloquerait l'application et les agents.

## 3. Configurer depuis le site

Ouvrez l'adresse du tunnel, saisissez le code de démarrage et choisissez un mot de passe. La page **Configuration** guide la suite :

1. **Adresse publique** : celle du tunnel.
2. **Clé OpenRouter** : à créer sur openrouter.ai/keys. Fixez-y une limite de dépense. « Tester l'IA » vérifie la clé.
3. **Machines** : chaque ajout affiche une commande à lancer sur la machine. Node.js 18 ou plus récent est installé via apt s'il manque.
4. **Sites** et **Proxmox**.
5. **Téléphones** : « Associer » affiche un code QR à scanner.

Mot de passe oublié :

```bash
sudo /usr/local/bin/alwaysprotected-reset-password
```

Un nouveau code de démarrage s'affiche. La configuration est conservée.

### Proxmox

Dans **Configuration**, « Ajouter » demande l'adresse et le mot de passe root de Proxmox. Le mot de passe sert une seule fois et n'est jamais enregistré : le serveur crée sur Proxmox l'utilisateur `alwaysprotected@pve`, en lecture seule (`PVEAuditor`), avec un jeton API. Si vous l'autorisez, il ajoute le droit `VM.PowerMgmt`. Ce droit permet de démarrer une VM, mais Proxmox ne le sépare pas de celui de l'arrêter ; alwaysProtected n'utilise que le démarrage.

Le serveur doit pouvoir joindre Proxmox sur le port 8006. Pour couper l'accès, supprimez cet utilisateur dans Proxmox : *Datacenter › Permissions › Users*.

## 4. Installer l'application Android

Installez `alwaysprotected.apk` sur le téléphone (Android 8 ou plus récent), associez-le, puis acceptez les notifications et l'exécution en arrière-plan. L'application garde sa propre connexion au serveur, sans service Google. Elle prévient aussi si le serveur lui-même ne répond plus depuis 10 minutes.

## Réparations

Quand une alerte s'ouvre, l'IA peut choisir **une** action dans une liste fermée, calculée par le serveur :

| Action | Effet |
|---|---|
| Redémarrer un service | `systemctl restart` |
| Redémarrer un conteneur | API Docker |
| Libérer de l'espace disque | journaux réduits à 200 Mo, cache apt, images Docker sans étiquette |
| Redémarrer la machine | `shutdown -r +1` |
| Démarrer une VM ou un LXC | API Proxmox |

- L'IA n'écrit jamais de commande. L'agent revérifie chaque action et n'utilise aucun shell.
- Rien ne s'exécute sans approbation depuis un téléphone associé. Le site ne peut pas approuver.
- Une proposition expire au bout de 24 heures, ou dès que l'alerte est résolue. Une action approuvée que l'agent ne récupère pas en 5 minutes est annulée.
- Pour réparer, l'agent tourne en root. `--lecture-seule` à l'installation l'interdit et le fait tourner sans privilège.

## À savoir

- **Données envoyées à OpenRouter** : noms des machines, services, conteneurs et sites, mesures et alertes. Pas les mots de passe, les jetons ni les journaux.
- **Secrets** : la clé OpenRouter et le secret Proxmox sont en clair dans la base SQLite, lisible uniquement par le compte du service.
- **Mises à jour en attente** : détectées avec apt seulement (Debian, Ubuntu, Raspberry Pi OS).

## Compilation

Le workflow GitHub **Compilation** teste le serveur et compile l'APK à chaque envoi. Les fichiers sont dans l'onglet Actions. Un tag `v…` crée une publication :

```bash
git tag v0.1.0 && git push origin v0.1.0
```

### Clé de signature de l'APK

Sans clé permanente, chaque APK est signé avec une clé temporaire et il faut désinstaller l'ancien avant d'installer le nouveau. Créez une clé une fois, et gardez-en une copie :

```bash
keytool -genkeypair -keystore release.jks -alias alwaysprotected -keyalg RSA -keysize 4096 -validity 10000 -dname CN=alwaysProtected
base64 -w0 release.jks
```

Puis ajoutez trois secrets dans *Settings › Secrets and variables › Actions* : `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD` et `ANDROID_KEY_ALIAS` (`alwaysprotected`).

### Développement

```bash
npm ci
npm test
npm start                                  # http://localhost:8420
cd android && ./gradlew assembleRelease    # SDK Android et Java 21 requis
```
