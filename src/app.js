const path = require('node:path');
const express = require('express');
const compression = require('compression');
const helmet = require('helmet');
const session = require('express-session');
const config = require('./config/env');
const { MySQLSessionStore } = require('./config/sessionStore');
const { ensureCsrfToken, verifyCsrf } = require('./middleware/csrf');
const { attachAuthContext } = require('./middleware/auth');
const {
  noCacheSensitive,
  permissionsPolicy,
  rejectParamPollution
} = require('./middleware/security');
const authPages = require('./modules/auth/auth.pages');
const governancePages = require('./routes/governance.pages');
const registersPages = require('./routes/registers.pages');
const trainingPages = require('./routes/training.pages');
const visitsPages = require('./routes/visits.pages');
const cascadingPages = require('./routes/cascading.pages');
const reportsPages = require('./routes/reports.pages');
const notificationsPages = require('./routes/notifications.pages');
const apiV1Router = require('./routes/api.v1');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');

/**
 * Builds and configures the Express application without binding a network port.
 */
function createApp({ enableSessionCleanup = config.nodeEnv !== 'test' } = {}) {
  const app = express();
  app.disable('x-powered-by');

  if (config.trustProxy > 0) {
    app.set('trust proxy', config.trustProxy);
  }

  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));

  app.use(compression());
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
          fontSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"]
        }
      },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
    })
  );
  app.use(permissionsPolicy);

  app.use(express.json({ limit: '256kb' }));
  app.use(express.urlencoded({ extended: true, limit: '256kb' }));
  app.use(
    '/public',
    express.static(path.join(__dirname, '..', 'public'), {
      etag: true,
      maxAge: config.isProduction ? '7d' : '1h'
    })
  );
  app.get('/public/vendor/chart.umd.min.js', (_req, res) => {
    res.sendFile(path.join(__dirname, '..', 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js'));
  });

  const sessionStore = new MySQLSessionStore({ ttlMs: config.session.maxAgeMs });
  if (enableSessionCleanup) {
    sessionStore.startCleanup();
  }
  app.locals.sessionStore = sessionStore;

  app.use(
    session({
      name: config.session.cookieName,
      secret: config.session.secret,
      store: sessionStore,
      resave: false,
      saveUninitialized: false,
      rolling: true,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.isProduction,
        maxAge: config.session.maxAgeMs
      }
    })
  );

  app.use(rejectParamPollution);
  app.use(ensureCsrfToken);
  app.use(attachAuthContext);
  app.use((req, res, next) => {
    res.locals.currentPath = req.path || '/';
    next();
  });
  app.use(noCacheSensitive);
  app.use(verifyCsrf);

  app.get('/', (req, res) => {
    if (req.user) {
      return res.redirect('/dashboard');
    }
    return res.render('home', {
      title: 'RU RPF',
      timezone: config.timezone
    });
  });

  app.use('/', authPages);
  app.use('/', governancePages);
  app.use('/', registersPages);
  app.use('/', trainingPages);
  app.use('/', visitsPages);
  app.use('/', cascadingPages);
  app.use('/', reportsPages);
  app.use('/', notificationsPages);
  app.use('/api/v1', apiV1Router);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
