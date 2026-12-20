import express from 'express';
import cors from 'cors';
import routes from './routes.js';
import { ALLOWED_ORIGINS } from './config.js';

const app = express();
app.disable('x-powered-by');
// The site and API share an origin, so cross-origin access is off unless ALLOWED_ORIGINS lists
// extra origins. Credentials (the session cookie) are never sent cross-origin.
app.use(cors({ origin: (origin, cb) => cb(null, Boolean(origin) && ALLOWED_ORIGINS.includes(origin)), credentials: false }));
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});
app.use(express.json({ limit: '12mb' }));
app.get('/api/health', (_req,res)=>res.json({ok:true,service:'hiral-jewels-api'}));
app.use('/api', routes);
// Netlify Functions may pass the rewritten path without the /api prefix.
// Mount the same router at both paths so production and local routing both work.
app.use(routes);
app.use((err,_req,res,_next)=>{
  if (err?.type === 'entity.parse.failed') return res.status(400).json({message:'Invalid JSON body'});
  if (err?.type === 'entity.too.large') return res.status(413).json({message:'Request is too large'});
  console.error(err); res.status(500).json({message:'Internal server error'});
});
export default app;
