import express from 'express';
import bcrypt from 'bcryptjs';
import nodemailer from 'nodemailer';
import { store, BCRYPT_ROUNDS, AdminNotConfiguredError } from './store.js';
import { clearSessionCookie, clientIp, createSession, getSessionToken, hashToken, requireAuth, requireSameOrigin, requireSession } from './auth.js';
import { isWeakPassword, passwordProblems } from './config.js';

const router = express.Router();
// Express 4 doesn't forward rejected promises from async handlers, so pass them to the error handler.
for (const method of ['get','post','put','patch','delete']) {
  const register = router[method].bind(router);
  router[method] = (path, ...handlers) => register(path, ...handlers.map(h => (req,res,next) => Promise.resolve(h(req,res,next)).catch(next)));
}

async function sendOwnerSms({ name, phone, message }) {
  const sid = process.env.TWILIO_ACCOUNT_SID, token = process.env.TWILIO_AUTH_TOKEN, from = process.env.TWILIO_FROM_NUMBER;
  const to = process.env.OWNER_PHONE || '917389098246';
  if (!sid || !token || !from || !to) return { sent:false, reason:'Twilio SMS is not configured.' };
  const text = `Hiral Jewels enquiry: ${name} (${phone}). ${message}`.slice(0,1500);
  const params = new URLSearchParams({ To:to.startsWith('+')?to:`+${to}`, From:from, Body:text });
  const auth = Buffer.from(`${sid}:${token}`).toString('base64');
  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, { method:'POST', headers:{Authorization:`Basic ${auth}`,'Content-Type':'application/x-www-form-urlencoded'}, body:params });
  if (!response.ok) throw new Error(`Twilio returned ${response.status}`); return {sent:true};
}

let marketCache = { data:null, expiresAt:0 };
const parseMoney = value => { const n=Number(String(value||'').replace(/[^0-9.]/g,'')); return Number.isFinite(n)?n:null; };
const htmlToText = html => String(html||'').replace(/<script[\s\S]*?<\/script>/gi,' ').replace(/<style[\s\S]*?<\/style>/gi,' ').replace(/<[^>]+>/g,' ').replace(/&nbsp;/gi,' ').replace(/&amp;/gi,'&').replace(/&#8377;/g,'₹').replace(/\s+/g,' ').trim();
async function getAIBRates() {
  const response=await fetch('https://allindiabullion.com/benchmark',{headers:{'User-Agent':'Hiral-Jewels/1.1'}});
  if(!response.ok) throw new Error(`All India Bullion returned ${response.status}`);
  const text=htmlToText(await response.text());
  const goldMatch=text.match(/Gold\s*999\s*\(24K\)[\s\S]{0,220}?₹\s*([0-9,]+)[\s\S]{0,80}?per\s*10\s*g/i);
  const silverMatch=text.match(/Silver\s*999[\s\S]{0,220}?₹\s*([0-9,]+)[\s\S]{0,80}?per\s*kg/i);
  const gold=parseMoney(goldMatch?.[1]), silver=parseMoney(silverMatch?.[1]);
  if(!gold || !silver) throw new Error('Could not parse AIB Gold/Silver independently');
  return { gold:{inrPer10g:Math.round(gold)}, silver:{inrPerKg:Math.round(silver)}, rateDate:new Date().toLocaleDateString('en-IN'), source:'All India Bullion · India-wide reference', note:'Gold 999 per 10g and Silver 999 per kg. Reference rates exclude GST, making charges and wastage.' };
}
// IBJA publishes the India benchmark rates in plain HTML; used when All India Bullion blocks server requests.
async function getIBJARates() {
  const response=await fetch('https://ibjarates.com/',{headers:{'User-Agent':'Mozilla/5.0 (compatible; Hiral-Jewels/1.1)'}});
  if(!response.ok) throw new Error(`IBJA returned ${response.status}`);
  const html=await response.text();
  const pick = id => { const m=html.match(new RegExp(`id="${id}"[^>]*>([^<]*)<`)); return parseMoney(m?.[1]); };
  let gold=pick('lblGold999_PM')||pick('lblGold999_AM'), silver=pick('lblSilver999_PM')||pick('lblSilver999_AM');
  let rateDate=new Date().toLocaleDateString('en-IN',{timeZone:'Asia/Kolkata'});
  if(!gold || !silver) {
    // On weekends and holidays IBJA publishes no daily rate; use the last published rate from its history data.
    const history = id => { const m=html.match(new RegExp(`id="${id}"[^>]*value="([^"]*)"`)); try { return m ? JSON.parse(m[1].replace(/&quot;/g,'"').replace(/&amp;/g,'&')) : null; } catch { return null; } };
    const g=history('HdnGold'), sv=history('HdnSilver');
    const last = arr => Array.isArray(arr) && arr.length ? Number(arr[arr.length-1]) : null;
    gold = gold || last(g?.purity999); silver = silver || last(sv?.silverRate);
    const date = g?.labels?.[g.labels.length-1] || sv?.labels?.[sv.labels.length-1];
    if(date) rateDate = `last published ${date}`;
  }
  if(!gold || !silver) throw new Error('Could not parse IBJA Gold/Silver');
  return { gold:{inrPer10g:Math.round(gold)}, silver:{inrPerKg:Math.round(silver)}, rateDate, source:'IBJA · India benchmark reference', note:'Gold 999 per 10g and Silver 999 per kg. Reference rates exclude GST, making charges and wastage.' };
}
async function getMarketRates() {
  try { return await getAIBRates(); }
  catch(e) { console.warn('All India Bullion unavailable, using IBJA', e.message); return getIBJARates(); }
}
router.get('/market/prices', async (_req,res)=>{ if(marketCache.data&&Date.now()<marketCache.expiresAt)return res.json(marketCache.data); try{const data=await getMarketRates(); marketCache={data,expiresAt:Date.now()+5*60000}; res.json(data);}catch(e){console.error(e);res.status(503).json({message:'Gold and silver rates are temporarily unavailable'});} });

// ---- Admin authentication ----
// Compared against when the username does not exist, so response time does not reveal valid usernames.
const DUMMY_HASH = '$2a$12$dM8O5LIGPb7VTDpUd.y.LOdvnJ.iqqFn1vlSgz8W7SBdWnbs7FKLu';
const loginRules = (ip, user) => [
  { key: `ipuser:${ip}:${user}`, max: 5, windowSeconds: 15 * 60, lockSeconds: 15 * 60 },
  { key: `ip:${ip}`, max: 20, windowSeconds: 15 * 60, lockSeconds: 30 * 60 },
  { key: `user:${user}`, max: 50, windowSeconds: 60 * 60, lockSeconds: 30 * 60 }
];
function tooMany(res, until) {
  const seconds = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000));
  res.setHeader('Retry-After', String(seconds));
  const minutes = Math.ceil(seconds / 60);
  return res.status(429).json({ message: `Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`, retryAfter: seconds });
}
const adminView = admin => ({ id: admin.id, username: admin.username });

router.post('/auth/login', requireSameOrigin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password || username.length > 100 || password.length > 200) {
    return res.status(400).json({ message: 'Enter your username and password.' });
  }
  const user = username.trim().toLowerCase();
  const rules = loginRules(clientIp(req), user);
  const keys = rules.map(r => r.key);
  const lockedUntil = await store.getLockout(keys);
  if (lockedUntil) return tooMany(res, lockedUntil);

  let admin;
  try { admin = await store.findAdmin(username); }
  catch (e) {
    if (e instanceof AdminNotConfiguredError) return res.status(503).json({ message: 'Admin login is not set up yet. Set a strong ADMIN_PASSWORD environment variable and redeploy.' });
    throw e;
  }
  const valid = await bcrypt.compare(password, admin?.password_hash || DUMMY_HASH);
  if (!admin || !valid) {
    await store.recordLoginFailure(rules);
    const nowLocked = await store.getLockout(keys);
    if (nowLocked) return tooMany(res, nowLocked);
    return res.status(401).json({ message: 'Invalid username or password' });
  }

  await store.clearLoginFailures([keys[0]]);
  const passwordChangeRequired = admin.mustChangePassword || isWeakPassword(password, admin.username);
  if (passwordChangeRequired && !admin.mustChangePassword) await store.setMustChangePassword(admin.id, true);
  const previous = getSessionToken(req);
  if (previous) await store.revokeSessionByHash(hashToken(previous));
  await createSession(req, res, admin);
  res.json({ admin: adminView(admin), passwordChangeRequired });
});

router.get('/auth/me', requireSession, (req, res) => res.json({ admin: adminView(req.admin), passwordChangeRequired: req.admin.mustChangePassword }));

// Ends the current session. Works even when the session is already gone.
router.post('/auth/logout', requireSameOrigin, async (req, res) => {
  const token = getSessionToken(req);
  if (token) await store.revokeSessionByHash(hashToken(token));
  clearSessionCookie(res);
  res.json({ success: true });
});

// Signs the admin out on every device, including this one.
router.post('/auth/logout-all', requireSession, async (req, res) => {
  const revoked = await store.revokeSessions(req.admin.id);
  clearSessionCookie(res);
  res.json({ success: true, revoked });
});

router.get('/auth/sessions', requireSession, async (req, res) => {
  const sessions = await store.listSessions(req.admin.id);
  res.json(sessions.map(s => ({ ...s, current: s.id === req.session.id })));
});

router.delete('/auth/sessions/:id', requireSession, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0 || !await store.revokeSession(req.admin.id, id)) return res.status(404).json({ message: 'Session not found' });
  if (id === req.session.id) clearSessionCookie(res);
  res.json({ success: true, current: id === req.session.id });
});

router.post('/auth/password', requireSession, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string' || !currentPassword || !newPassword) {
    return res.status(400).json({ message: 'Enter your current and new password.' });
  }
  const rule = [{ key: `pwchange:${req.admin.id}`, max: 5, windowSeconds: 15 * 60, lockSeconds: 15 * 60 }];
  const lockedUntil = await store.getLockout([rule[0].key]);
  if (lockedUntil) return tooMany(res, lockedUntil);

  const admin = await store.getAdminById(req.admin.id);
  if (!admin || currentPassword.length > 200 || !await bcrypt.compare(currentPassword, admin.password_hash)) {
    await store.recordLoginFailure(rule);
    return res.status(400).json({ message: 'Current password is incorrect.', field: 'currentPassword' });
  }
  const problems = passwordProblems(newPassword, admin.username);
  if (newPassword === currentPassword) problems.push('Choose a password different from the current one.');
  if (problems.length) return res.status(400).json({ message: problems.join(' '), problems, field: 'newPassword' });

  await store.clearLoginFailures([rule[0].key]);
  // Revoke every session (other devices and this one) and start a fresh session here.
  await store.updateAdminPassword(admin.id, await bcrypt.hash(newPassword, BCRYPT_ROUNDS));
  await createSession(req, res, admin);
  res.json({ success: true, message: 'Password changed. All other devices have been signed out.' });
});

router.get('/products',async (_req,res)=>res.json(await store.getProducts()));
router.get('/products/:id',async (req,res)=>{const p=await store.getProduct(req.params.id); if(!p)return res.status(404).json({message:'Product not found'}); res.json(p);});
router.post('/products',requireAuth,async (req,res)=>{const p=req.body||{}; if(!p.name||!p.category||Number(p.price)<0)return res.status(400).json({message:'Name, category and valid price are required'}); res.status(201).json(await store.createProduct(p));});
router.put('/products/:id',requireAuth,async (req,res)=>{const p=await store.updateProduct(req.params.id,req.body||{}); if(!p)return res.status(404).json({message:'Product not found'}); res.json(p);});
router.delete('/products/:id',requireAuth,async (req,res)=>{if(!await store.deleteProduct(req.params.id))return res.status(404).json({message:'Product not found'});res.json({success:true});});

router.post('/orders/email',async(req,res)=>{const {customer={},items=[]}=req.body||{}; if(!items.length)return res.status(400).json({message:'Your bag is empty.'}); if(!customer.name||!customer.phone)return res.status(400).json({message:'Name and phone are required.'}); const recipient=process.env.ORDER_EMAIL_TO||'tanishmahajan1997@gmail.com'; const rows=items.map(i=>`• ${i.name} × ${Number(i.quantity||1)} | ${i.category||''} | ${i.material||''} | ${i.stone||''}`).join('\n'); const body=['New Hiral Jewels Bag Enquiry','',`Customer: ${customer.name}`,`Phone: ${customer.phone}`,`Email: ${customer.email||'Not provided'}`,'','Selected Products:',rows,'',`Message: ${customer.message||'No additional message'}`].join('\n'); const subject=`Hiral Jewels Bag Enquiry — ${customer.name}`; const mailto=`mailto:${recipient}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`; let saved=false; try{await store.createEnquiry({name:customer.name,phone:customer.phone,email:customer.email||'',message:body});saved=true;}catch(e){console.error('Saving bag enquiry failed:',e);} try{await sendOwnerSms({name:customer.name,phone:customer.phone,message:`Bag enquiry: ${items.length} item(s)`});}catch(e){console.error(e);} if(!process.env.SMTP_HOST||!process.env.SMTP_USER||!process.env.SMTP_PASS){if(!saved)return res.status(500).json({message:'Could not send your bag enquiry. Please try WhatsApp.',mailto}); return res.json({success:true,emailSent:false,mailto,message:'Thank you! Your bag enquiry has been received by Hiral Jewels. We will contact you soon.'});} try{ const transporter=nodemailer.createTransport({host:process.env.SMTP_HOST,port:Number(process.env.SMTP_PORT||587),secure:String(process.env.SMTP_SECURE||'false')==='true',auth:{user:process.env.SMTP_USER,pass:process.env.SMTP_PASS}}); await transporter.sendMail({from:process.env.SMTP_FROM||process.env.SMTP_USER,to:recipient,replyTo:customer.email||undefined,subject,text:body}); res.json({success:true,emailSent:true,message:`Bag enquiry sent to ${recipient}.`});}catch(e){console.error(e);if(saved)return res.json({success:true,emailSent:false,mailto,message:'Thank you! Your bag enquiry has been received by Hiral Jewels. We will contact you soon.'});res.status(500).json({message:'Could not send the bag email. Please try WhatsApp.',mailto});} });

router.post('/enquiries',async(req,res)=>{const {name,phone,email='',message=''}=req.body||{};if(!name||!phone)return res.status(400).json({message:'Name and phone are required'});const item=await store.createEnquiry({name,phone,email,message});let sms={sent:false};try{sms=await sendOwnerSms({name,phone,message});}catch(e){console.error(e);}res.status(201).json({id:item.id,success:true,smsSent:Boolean(sms.sent)});});
router.get('/enquiries',requireAuth,async(_req,res)=>res.json(await store.getEnquiries()));
router.patch('/enquiries/:id/status',requireAuth,async(req,res)=>{if(!['new','contacted','closed'].includes(req.body?.status))return res.status(400).json({message:'Invalid status'});const item=await store.updateEnquiryStatus(req.params.id,req.body.status);if(!item)return res.status(404).json({message:'Enquiry not found'});res.json(item);});

export default router;
