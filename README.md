# Number Garden

Number Garden is a shared math-practice app for grades 3-5. Learner accounts, question history, coins, backgrounds, and sessions are stored in MongoDB so multiple learners can use the same running server at once.

## Run locally

Requires Node.js 20 or newer.

Install the dependencies first:

```powershell
npm.cmd install
```

Set `MONGODB_URI` in `.env` to a MongoDB Atlas connection string or a local MongoDB connection string. Optionally set `MONGODB_DB=number_garden`. If Node reports `querySrv ECONNREFUSED`, set `MONGODB_DNS_SERVERS=1.1.1.1` if your network allows Cloudflare DNS. Keep the URI private. The server will not start until MongoDB is reachable.

Then start the app:

```powershell
npm.cmd start
```

Open `http://127.0.0.1:3000`. MongoDB starts with fresh app data; the old SQLite accounts are not transferred. First startup creates an admin account with username `admin` and writes its randomly generated password to `.admin-credentials.txt`. Keep that file private and change the password from the Admin dashboard after signing in. The file is excluded from Git.

Learners use **New learner** to create their own username and password. Admins sign in from the same screen. The Admin dashboard lists learner progress, recent answers, and coin controls.

## Shared hosting

The default server address is local to this computer. To let other devices connect, deploy the app to a trusted server and set `HOST=0.0.0.0`. Put it behind HTTPS before sharing it over the internet; do not send passwords over an untrusted plain-HTTP connection. Set a long, random `SESSION_SECRET`, and use a persistent disk for the `data/` directory so accounts and progress survive restarts. `NODE_ENV=production` enables secure session cookies; set `TRUST_PROXY=1` when HTTPS is terminated by a trusted reverse proxy.

MongoDB Atlas is the simplest option when learners connect from multiple devices. Use a persistent MongoDB deployment and keep the connection URI out of source control.

## Separate frontend and backend

The frontend can be published from the repository root with GitHub Pages at `https://denystitov9-svg.github.io/Math/`. The `api-base-url` in `index.html` must point to the Render web service URL.

Configure the Render web service with **Root Directory** `server`, **Build Command** `npm install`, and **Start Command** `npm start`. Set these environment variables in Render:

- `HOST=0.0.0.0`
- `NODE_ENV=production`
- `TRUST_PROXY=1`
- `FRONTEND_ORIGIN=https://denystitov9-svg.github.io`
- `MONGODB_URI`, `MONGODB_DB`, and a strong `SESSION_SECRET`
- `ADMIN_USERNAME` and `ADMIN_PASSWORD`

Leave `PORT` unset; Render provides it. GitHub Pages and Render use separate origins, so sign-in depends on cross-site cookies being allowed by the browser. Strict third-party-cookie blocking may prevent sessions from working.

## Data

Learner data lives in MongoDB collections. The old `data/number-garden.sqlite` file is left untouched as a backup but is not used by the app. Passwords are stored as bcrypt hashes. Learners can access only their own progress; admin endpoints require an authenticated admin account.
