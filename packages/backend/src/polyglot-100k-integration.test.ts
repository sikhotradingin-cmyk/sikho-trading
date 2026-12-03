import test from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from './server.js';

test('Master 100K Architecture: Polyglot DB, Web Platform & Redis Sync Integration', async (t) => {
  const { app } = await buildServer(undefined, 'DEMO');
  t.after(async () => {
    await app.close();
  });

  // 1. Multi-Database Health Check (/health/ready)
  const healthRes = await app.inject({
    method: 'GET',
    url: '/health/ready',
  });
  assert.equal(healthRes.statusCode, 200);
  const healthJson = healthRes.json();
  assert.equal(healthJson.status, 'UP');
  assert.equal(healthJson.services.redis.status, 'UP');
  assert.equal(healthJson.services.postgres.status, 'UP');
  assert.equal(healthJson.services.mongodb.status, 'UP');
  assert.equal(healthJson.services.mysql.status, 'UP');

  // 2. User Registration & Sync to MySQL User Directory
  const regRes = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    headers: { 'x-client-platform': 'web' },
    payload: {
      email: 'arjun.trader@sikhotrading.in',
      name: 'Arjun Trader',
      password: 'StrongPassword#123',
    },
  });
  assert.equal(regRes.statusCode, 200);
  const { token, user } = regRes.json();
  assert.ok(token);
  assert.equal(user.email, 'arjun.trader@sikhotrading.in');

  // 3. Admin Users Search (Powered by MySQL / PostgreSQL)
  const adminUsersRes = await app.inject({
    method: 'GET',
    url: '/api/v1/admin/users?q=arjun',
  });
  assert.equal(adminUsersRes.statusCode, 200);
  const adminUsersJson = adminUsersRes.json();
  assert.ok(adminUsersJson.total >= 1);
  const foundUser = adminUsersJson.users.find((u: any) => u.userId === user.userId);
  assert.ok(foundUser);
  assert.equal(foundUser.email, 'arjun.trader@sikhotrading.in');
  assert.equal(foundUser.platformSource, 'web');

  // 4. sikhotrading.in Web Courses & Articles
  const coursesRes = await app.inject({
    method: 'GET',
    url: '/api/v1/web/courses',
  });
  assert.equal(coursesRes.statusCode, 200);
  const coursesJson = coursesRes.json();
  assert.ok(coursesJson.courses.length > 0);
  const firstCourse = coursesJson.courses[0];

  const singleCourseRes = await app.inject({
    method: 'GET',
    url: `/api/v1/web/courses/${firstCourse.id}`,
  });
  assert.equal(singleCourseRes.statusCode, 200);
  assert.equal(singleCourseRes.json().course.id, firstCourse.id);

  const articlesRes = await app.inject({
    method: 'GET',
    url: '/api/v1/web/articles',
  });
  assert.equal(articlesRes.statusCode, 200);
  assert.ok(articlesRes.json().articles.length > 0);

  // 5. sikhotrading.in Referrals Program
  const refRes = await app.inject({
    method: 'POST',
    url: '/api/v1/web/referrals',
    headers: { authorization: `Bearer ${token}` },
    payload: {
      referralCode: 'SIKHO_WELCOME',
      referrerUserId: 'top_referrer_01',
    },
  });
  assert.equal(refRes.statusCode, 200);
  assert.equal(refRes.json().success, true);

  const refSummaryRes = await app.inject({
    method: 'GET',
    url: '/api/v1/web/referrals',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(refSummaryRes.statusCode, 200);
  assert.ok(refSummaryRes.json().referralCode);

  // 6. Chart Drawings with MongoDB & PostgreSQL Dual Persistence
  const saveDrawingsRes = await app.inject({
    method: 'POST',
    url: '/api/v1/drawings',
    headers: { authorization: `Bearer ${token}` },
    payload: {
      instrumentId: 'NSE_INDEX:NIFTY 50',
      drawings: [
        { id: 'fib_1', type: 'fibonacci_retracement', levels: [0.382, 0.5, 0.618] },
        { id: 'trend_1', type: 'trend_line', p1: { x: 100, y: 24500 }, p2: { x: 200, y: 24800 } },
      ],
    },
  });
  assert.equal(saveDrawingsRes.statusCode, 200);
  assert.equal(saveDrawingsRes.json().count, 2);

  const getDrawingsRes = await app.inject({
    method: 'GET',
    url: '/api/v1/drawings?instrumentId=NSE_INDEX:NIFTY 50',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(getDrawingsRes.statusCode, 200);
  assert.equal(getDrawingsRes.json().drawings.length, 2);
});
