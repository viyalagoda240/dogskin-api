import fs from 'fs';
// End-to-end test of the whole workflow.
// 1) fresh database:   mysql -u root -p < sql/schema.sql
// 2) test admin:       npm run create-admin -- "Test Admin" admin@test.com "Admin12345"
// 3) dev server with NO SMTP (codes are printed):  npm start > server.log
// 4) run:              node tests/e2e.mjs server.log
const B = process.env.API_URL || 'http://localhost:4000/api';
const LOG = process.argv[2] || 'server.log';
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDQooorjPpD/9k=', 'base64');
let pass = 0, fail = 0;
const check = (name, cond, extra='') => { cond ? pass++ : fail++; console.log(`${cond ? '✅' : '❌'} ${name} ${cond ? '' : extra}`); };
async function call(method, path, { token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) payload = form; else if (body) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const r = await fetch(B + path, { method, headers, body: payload });
  return { status: r.status, data: await r.json().catch(() => null) };
}
const lastCode = (email) => {
  const log = fs.readFileSync(LOG, 'utf8').split('[DEV EMAIL] to=' + email).pop();
  return log.match(/code to .*? is (\d{6})/)[1];
};
const img = () => new Blob([JPEG], { type: 'image/jpeg' });

// ---- owner registration + verification
let r = await call('POST', '/auth/register', { body: { full_name: 'Nimal Perera', email: 'owner@test.com', password: 'weak' } });
check('weak password rejected', r.status === 400 && r.data.error.code === 'VALIDATION_ERROR');
r = await call('POST', '/auth/register', { body: { full_name: 'Nimal Perera', email: 'Owner@Test.com', password: 'Owner12345' } });
check('owner registers', r.status === 201, JSON.stringify(r.data));
r = await call('POST', '/auth/login', { body: { email: 'owner@test.com', password: 'Owner12345' } });
check('login blocked before verification', r.status === 403 && r.data.error.code === 'EMAIL_NOT_VERIFIED');
r = await call('POST', '/auth/verify-email', { body: { email: 'owner@test.com', code: '000000' } });
check('wrong code rejected', r.status === 400);
r = await call('POST', '/auth/verify-email', { body: { email: 'owner@test.com', code: lastCode('owner@test.com') } });
check('verify email -> tokens', r.status === 200 && r.data.access_token, JSON.stringify(r.data));
let owner = r.data.access_token, ownerRefresh = r.data.refresh_token;
r = await call('POST', '/auth/refresh', { body: { refresh_token: ownerRefresh } });
check('refresh rotates token', r.status === 200 && r.data.refresh_token !== ownerRefresh);
const r2 = await call('POST', '/auth/refresh', { body: { refresh_token: ownerRefresh } });
check('old refresh token rejected', r2.status === 401);
owner = r.data.access_token;

// ---- dogs
let form = new FormData();
form.append('name', 'Rocky'); form.append('breed', 'Labrador'); form.append('sex', 'male');
form.append('date_of_birth', '2021-04-10'); form.append('weight_kg', '28.5'); form.append('photo', img(), 'rocky.jpg');
r = await call('POST', '/dogs', { token: owner, form });
check('create dog with photo', r.status === 201 && r.data.dog.photo_url, JSON.stringify(r.data));
const dogId = r.data.dog.id;
r = await call('PATCH', `/dogs/${dogId}`, { token: owner, body: { weight_kg: 29 } });
check('edit dog', r.status === 200 && r.data.dog.weight_kg === 29, JSON.stringify(r.data));

// ---- admin setup: model + instructions (incl. vet-only medication)
r = await call('POST', '/auth/login', { body: { email: 'admin@test.com', password: 'Admin12345' } });
const admin = r.data.access_token;
check('admin login', !!admin);
r = await call('POST', '/admin/models', { token: admin, body: { version: 'effb0-v2', backbone: 'efficientnetb0',
  classes: ['bacterial_dermatosis','demodicosis','dermatitis','fungal_infection','healthy','hypersensitivity','ringworm'],
  metrics: { test_macro_f1: 0.8 }, confidence_threshold: 0.7, activate: true } });
check('admin adds model version', r.status === 201, JSON.stringify(r.data));
const diseases = (await call('GET', '/admin/diseases', { token: admin })).data.diseases;
const derm = diseases.find(d => d.code === 'dermatitis'), ring = diseases.find(d => d.code === 'ringworm');
r = await call('POST', '/admin/instructions', { token: admin, body: { disease_id: derm.id, category: 'home_care', title: 'Keep it clean and dry', content: 'Gently clean the area and stop licking.' } });
check('admin adds instruction', r.status === 201);
r = await call('POST', '/admin/instructions', { token: admin, body: { disease_id: derm.id, category: 'medication', title: 'Medicine plan', content: 'Vet-prescribed medicine details.' } });
check('medication forced to require vet confirmation', r.data.instruction.requires_vet_confirmation === 1);
await call('POST', '/admin/instructions', { token: admin, body: { disease_id: ring.id, category: 'medication', title: 'Ringworm medicine', content: 'Vet-prescribed antifungal plan.' } });

// ---- owner scans
form = new FormData();
form.append('dog_id', dogId); form.append('predicted_code', 'dermatitis'); form.append('confidence', '0.61');
form.append('top_predictions', JSON.stringify([{ code: 'dermatitis', p: 0.61 }, { code: 'hypersensitivity', p: 0.246 }]));
form.append('body_area', 'back'); form.append('affected_area_percent', '12'); form.append('images', img(), 'a.jpg');
r = await call('POST', '/scans', { token: owner, form });
check('create scan', r.status === 201, JSON.stringify(r.data));
const scanId = r.data.scan.id;
check('uncertain flag (0.61 < 0.70 threshold)', r.data.scan.is_uncertain === 1);
check('only non-medication instructions shown', r.data.instructions.length === 2 && !r.data.instructions.some(i => i.title === 'Medicine plan'),
  JSON.stringify(r.data.instructions.map(i => i.title)));

form = new FormData();
form.append('predicted_code', 'healthy'); form.append('confidence', '0.9'); form.append('images', img(), 'b.jpg');
form.append('vet_review_requested', 'false');
r = await call('POST', '/scans', { token: owner, form });
check('quick scan without dog', r.status === 201 && r.data.scan.dog_id === null && r.data.scan.status === 'closed');
const quickId = r.data.scan.id;
r = await call('PATCH', `/scans/${quickId}`, { token: owner, body: { dog_id: dogId } });
check('save quick scan to dog', r.data.scan.dog_id === dogId);

// ---- vet registration + approval
r = await call('POST', '/auth/register-vet', { body: { full_name: 'Dr. Silva', email: 'vet@test.com', password: 'Vet123456', license_no: 'SLVC-1234', clinic_name: 'Paws Clinic', clinic_phone: '0771234567' } });
check('vet registers', r.status === 201);
r = await call('POST', '/auth/verify-email', { body: { email: 'vet@test.com', code: lastCode('vet@test.com') } });
let vet = r.data.access_token;
check('vet verified, not yet approved', r.data.user.vet_approved === false);
r = await call('GET', '/vet/queue', { token: vet });
check('unapproved vet blocked from queue', r.status === 403 && r.data.error.code === 'VET_NOT_APPROVED');
const vetId = (await call('GET', '/admin/users?pending_vets=true', { token: admin })).data.users[0].id;
r = await call('POST', `/admin/vets/${vetId}/approve`, { token: admin });
check('admin approves vet', r.status === 200);

// ---- vet review workflow
r = await call('GET', '/vet/queue', { token: vet });
check('queue shows the case', r.data.cases.some(c => c.scan_id === scanId), JSON.stringify(r.data));
r = await call('POST', `/vet/scans/${scanId}/claim`, { token: vet });
check('vet claims case', r.status === 200 && r.data.scan.status === 'in_review');
check('vet sees owner + dog history', r.data.owner.email === 'owner@test.com' && r.data.dog_history.length === 1);

r = await call('POST', `/vet/scans/${scanId}/review`, { token: vet, body: { decision: 'more_images_requested', opinion: 'I need a clearer photo.', } });
check('image request needs a message', r.status === 400);
r = await call('POST', `/vet/scans/${scanId}/review`, { token: vet, body: { decision: 'more_images_requested', opinion: 'Hard to judge from this photo.', image_request_message: 'Close-up of the lesion in daylight' } });
check('vet requests more images', r.status === 201 && r.data.scan.status === 'more_images_requested', JSON.stringify(r.data));
const reqId = r.data.image_requests[0].id;

let notes = (await call('GET', '/notifications', { token: owner })).data;
check('owner notified', notes.unread >= 1 && notes.notifications[0].type === 'images_requested');

form = new FormData(); form.append('image_request_id', reqId); form.append('images', img(), 'c.jpg');
r = await call('POST', `/scans/${scanId}/images`, { token: owner, form });
check('owner uploads requested image -> back to vet', r.status === 201 && r.data.scan.status === 'in_review' && r.data.image_requests[0].status === 'fulfilled', JSON.stringify(r.data.scan));

r = await call('POST', `/scans/${scanId}/messages`, { token: owner, body: { body: 'He keeps scratching at night.' } });
check('owner messages vet', r.status === 201);
r = await call('GET', `/vet/scans/${scanId}/messages`, { token: vet });
check('vet reads message', r.data.messages.length === 1);

const wrongInstr = (await call('GET', `/vet/scans/${scanId}`, { token: vet })).data.instructions[0].id;
r = await call('POST', `/vet/scans/${scanId}/review`, { token: vet, body: {
  decision: 'corrected', corrected_disease_code: 'ringworm', affected_area_percent: 18, severity_level: 'moderate',
  urgency: 'soon', opinion: 'This looks like ringworm, not dermatitis.', custom_instructions: 'Keep him away from children for now.' } });
check('vet corrects diagnosis', r.status === 201 && r.data.scan.status === 'corrected' && r.data.scan.final_code === 'ringworm', JSON.stringify(r.data).slice(0,400));
const ins = r.data.instructions;
check('old app instructions withdrawn', ins.filter(i => i.source === 'app' && i.is_withdrawn).length === 2);
check('ringworm instructions incl. medicine + vet note added',
  ins.some(i => i.title === 'Ringworm medicine' && !i.is_withdrawn) && ins.some(i => i.source === 'vet'), JSON.stringify(ins.map(i=>[i.title,i.is_withdrawn])));
check('severity set by vet', r.data.scan.affected_area_percent === 18 && r.data.scan.severity_source === 'vet');

// ---- owner sees result
r = await call('GET', `/scans/${scanId}`, { token: owner });
check('owner sees vet review with clinic contact', r.data.reviews.at(-1).clinic_phone === '0771234567');
r = await call('GET', `/dogs/${dogId}/timeline`, { token: owner });
check('dog timeline has 2 records', r.data.records.length === 2);
r = await call('GET', '/dogs', { token: owner });
check('dog list with last scan', r.data.dogs[0].scan_count === 2);

// ---- access control
r = await call('GET', `/admin/users`, { token: owner });
check('owner blocked from admin', r.status === 403);
r = await call('GET', `/scans/${scanId}`, { token: vet });
check('vet blocked from owner routes', r.status === 403);

// ---- admin: pages, stats, suspend
r = await call('PUT', '/admin/pages/about', { token: admin, body: { title: 'About DogSkin', content: 'Final-year project...' } });
check('admin edits About page', r.status === 200);
r = await call('GET', '/public/pages/about');
check('public About page', r.data.page.title === 'About DogSkin');
r = await call('GET', '/admin/stats', { token: admin });
check('admin stats', r.status === 200 && r.data.reviews.corrected === 1, JSON.stringify(r.data));
r = await call('PATCH', `/admin/users/${vetId}/status`, { token: admin, body: { status: 'suspended' } });
r = await call('GET', '/vet/queue', { token: vet });
check('suspended vet blocked', r.status === 403 && r.data.error.code === 'ACCOUNT_SUSPENDED');
r = await call('GET', '/admin/audit-logs', { token: admin });
check('audit log recorded', r.data.logs.length >= 5);

// ---- password reset + delete dog
await call('POST', '/auth/forgot-password', { body: { email: 'owner@test.com' } });
r = await call('POST', '/auth/reset-password', { body: { email: 'owner@test.com', code: lastCode('owner@test.com'), new_password: 'NewPass123' } });
check('password reset', r.status === 200, JSON.stringify(r.data));
r = await call('POST', '/auth/login', { body: { email: 'owner@test.com', password: 'NewPass123' } });
owner = r.data.access_token;
check('login with new password', !!owner);
r = await call('DELETE', `/dogs/${dogId}`, { token: owner });
r = await call('GET', '/dogs', { token: owner });
check('dog deleted', r.data.dogs.length === 0);

console.log(`\n${pass} passed, ${fail} failed`);
