import {
  AppConfigRecord,
  ReferralRecord,
  UserDirectoryRecord,
  WebArticleRecord,
  WebCourseRecord,
} from '../types.js';

export interface IMysqlService {
  isEmulated(): boolean;
  ping(): Promise<boolean>;
  close(): Promise<void>;

  // User Directory (sync with auth)
  upsertUser(user: Partial<UserDirectoryRecord> & { userId: string }): Promise<void>;
  getUser(userId: string): Promise<UserDirectoryRecord | null>;
  searchUsers(
    query?: string,
    page?: number,
    limit?: number
  ): Promise<{ users: UserDirectoryRecord[]; total: number; page: number; limit: number }>;

  // Web Courses & Content
  listCourses(): Promise<WebCourseRecord[]>;
  getCourse(courseId: string): Promise<WebCourseRecord | null>;
  listArticles(category?: string): Promise<WebArticleRecord[]>;

  // Referrals
  createReferral(referrerUserId: string, referredUserId: string, referralCode: string): Promise<ReferralRecord>;
  getReferralSummary(userId: string): Promise<{
    referralCode: string;
    totalReferrals: number;
    qualifiedReferrals: number;
    rewardsGranted: number;
  }>;

  // Config & Banners
  getConfig(key: string): Promise<any | null>;
  setConfig(key: string, value: any): Promise<void>;
}

export class EmulatedMysqlService implements IMysqlService {
  private users = new Map<string, UserDirectoryRecord>();
  private courses = new Map<string, WebCourseRecord>();
  private articles = new Map<string, WebArticleRecord>();
  private referrals = new Map<string, ReferralRecord>();
  private config = new Map<string, AppConfigRecord>();

  constructor() {
    this.seedDefaultContent();
  }

  private seedDefaultContent() {
    this.courses.set('course-1', {
      id: 'course-1',
      title: 'Basics of Indian Stock Market & Price Action',
      slug: 'basics-of-indian-stock-market',
      description: 'Master candlesticks, support & resistance, and risk management on NSE/BSE.',
      modules: [
        { id: 'm1', title: 'Market Structure & Timings', durationMinutes: 20 },
        { id: 'm2', title: 'Reading Candlestick Formations', durationMinutes: 35 },
      ],
      isPublished: true,
      createdAt: Date.now(),
    });

    this.articles.set('art-1', {
      id: 'art-1',
      title: 'How to Manage Risk in Futures & Options (F&O)',
      slug: 'risk-management-in-fno',
      category: 'F&O',
      content: 'Never risk more than 2% of your capital on a single options trade...',
      readTimeMinutes: 5,
      isPublished: true,
      createdAt: Date.now(),
    });
  }

  public isEmulated(): boolean {
    return true;
  }

  public async ping(): Promise<boolean> {
    return true;
  }

  public async close(): Promise<void> {
    this.users.clear();
    this.courses.clear();
    this.articles.clear();
    this.referrals.clear();
    this.config.clear();
  }

  public async upsertUser(user: Partial<UserDirectoryRecord> & { userId: string }): Promise<void> {
    const existing = this.users.get(user.userId);
    const updated: UserDirectoryRecord = {
      userId: user.userId,
      email: user.email ?? existing?.email,
      name: user.name ?? existing?.name,
      googleSub: user.googleSub ?? existing?.googleSub,
      avatarUrl: user.avatarUrl ?? existing?.avatarUrl,
      authProvider: user.authProvider ?? existing?.authProvider ?? 'email',
      platformSource: user.platformSource ?? existing?.platformSource ?? 'android',
      lastLoginAt: user.lastLoginAt ?? Date.now(),
      createdAt: existing?.createdAt ?? Date.now(),
    };
    this.users.set(user.userId, updated);
  }

  public async getUser(userId: string): Promise<UserDirectoryRecord | null> {
    return this.users.get(userId) ?? null;
  }

  public async searchUsers(
    query?: string,
    page: number = 1,
    limit: number = 20
  ): Promise<{ users: UserDirectoryRecord[]; total: number; page: number; limit: number }> {
    let list = Array.from(this.users.values());
    if (query && query.trim()) {
      const q = query.toLowerCase().trim();
      list = list.filter(
        (u) =>
          u.userId.toLowerCase().includes(q) ||
          (u.email && u.email.toLowerCase().includes(q)) ||
          (u.name && u.name.toLowerCase().includes(q))
      );
    }
    const total = list.length;
    const startIndex = (page - 1) * limit;
    const paginated = list.slice(startIndex, startIndex + limit);
    return { users: paginated, total, page, limit };
  }

  public async listCourses(): Promise<WebCourseRecord[]> {
    return Array.from(this.courses.values()).filter((c) => c.isPublished);
  }

  public async getCourse(courseId: string): Promise<WebCourseRecord | null> {
    return this.courses.get(courseId) ?? null;
  }

  public async listArticles(category?: string): Promise<WebArticleRecord[]> {
    let list = Array.from(this.articles.values()).filter((a) => a.isPublished);
    if (category) {
      list = list.filter((a) => a.category.toLowerCase() === category.toLowerCase());
    }
    return list;
  }

  public async createReferral(
    referrerUserId: string,
    referredUserId: string,
    referralCode: string
  ): Promise<ReferralRecord> {
    const id = `ref_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const rec: ReferralRecord = {
      id,
      referrerUserId,
      referredUserId,
      referralCode,
      status: 'QUALIFIED',
      rewardGranted: false,
      createdAt: Date.now(),
    };
    this.referrals.set(id, rec);
    return rec;
  }

  public async getReferralSummary(userId: string): Promise<{
    referralCode: string;
    totalReferrals: number;
    qualifiedReferrals: number;
    rewardsGranted: number;
  }> {
    const list = Array.from(this.referrals.values()).filter((r) => r.referrerUserId === userId);
    const qualified = list.filter((r) => r.status === 'QUALIFIED' || r.status === 'REWARDED');
    const rewarded = list.filter((r) => r.rewardGranted);
    return {
      referralCode: `SIKHO_${userId.substring(0, 6).toUpperCase()}`,
      totalReferrals: list.length,
      qualifiedReferrals: qualified.length,
      rewardsGranted: rewarded.length,
    };
  }

  public async getConfig(key: string): Promise<any | null> {
    return this.config.get(key)?.value ?? null;
  }

  public async setConfig(key: string, value: any): Promise<void> {
    this.config.set(key, { key, value, updatedAt: Date.now() });
  }
}

export class RealMysqlService implements IMysqlService {
  private pool: any;

  constructor(mysqlUrl: string) {
    const mysql = require('mysql2/promise');
    this.pool = mysql.createPool({
      uri: mysqlUrl,
      waitForConnections: true,
      connectionLimit: 20,
      queueLimit: 0,
      enableKeepAlive: true,
      keepAliveInitialDelay: 0,
    });
    this.initSchema().catch((err) => {
      console.error('[MySQL Schema Init Error]', err.message);
    });
  }

  public isEmulated(): boolean {
    return false;
  }

  private async initSchema(): Promise<void> {
    try {
      await this.pool.execute(`
        CREATE TABLE IF NOT EXISTS users_directory (
          user_id VARCHAR(128) PRIMARY KEY,
          email VARCHAR(255),
          name VARCHAR(255),
          google_sub VARCHAR(128),
          avatar_url TEXT,
          auth_provider VARCHAR(64) DEFAULT 'email',
          platform_source VARCHAR(32) DEFAULT 'android',
          last_login_at BIGINT NOT NULL,
          created_at BIGINT NOT NULL,
          INDEX idx_users_email (email),
          INDEX idx_users_last_login (last_login_at DESC)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
      `);

      await this.pool.execute(`
        CREATE TABLE IF NOT EXISTS web_courses (
          id VARCHAR(128) PRIMARY KEY,
          title VARCHAR(255) NOT NULL,
          slug VARCHAR(255) UNIQUE NOT NULL,
          description TEXT,
          modules JSON,
          is_published BOOLEAN DEFAULT TRUE,
          created_at BIGINT NOT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
      `);

      await this.pool.execute(`
        CREATE TABLE IF NOT EXISTS web_articles (
          id VARCHAR(128) PRIMARY KEY,
          title VARCHAR(255) NOT NULL,
          slug VARCHAR(255) UNIQUE NOT NULL,
          category VARCHAR(64) NOT NULL,
          content LONGTEXT,
          read_time_minutes INT DEFAULT 5,
          is_published BOOLEAN DEFAULT TRUE,
          created_at BIGINT NOT NULL,
          INDEX idx_article_category (category)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
      `);

      await this.pool.execute(`
        CREATE TABLE IF NOT EXISTS referrals (
          id VARCHAR(128) PRIMARY KEY,
          referrer_user_id VARCHAR(128) NOT NULL,
          referred_user_id VARCHAR(128) NOT NULL,
          referral_code VARCHAR(64) NOT NULL,
          status VARCHAR(32) DEFAULT 'PENDING',
          reward_granted BOOLEAN DEFAULT FALSE,
          created_at BIGINT NOT NULL,
          INDEX idx_referrer (referrer_user_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
      `);

      await this.pool.execute(`
        CREATE TABLE IF NOT EXISTS app_config_and_banners (
          config_key VARCHAR(128) PRIMARY KEY,
          config_value JSON NOT NULL,
          updated_at BIGINT NOT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
      `);
    } catch (err: any) {
      console.warn('[MySQL Init Notice]', err.message);
    }
  }

  public async ping(): Promise<boolean> {
    try {
      const [rows]: any = await this.pool.query('SELECT 1 as val');
      return rows && rows[0]?.val === 1;
    } catch {
      return false;
    }
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }

  public async upsertUser(user: Partial<UserDirectoryRecord> & { userId: string }): Promise<void> {
    const now = Date.now();
    await this.pool.execute(
      `
      INSERT INTO users_directory (
        user_id, email, name, google_sub, avatar_url, auth_provider, platform_source, last_login_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        email = COALESCE(VALUES(email), email),
        name = COALESCE(VALUES(name), name),
        google_sub = COALESCE(VALUES(google_sub), google_sub),
        avatar_url = COALESCE(VALUES(avatar_url), avatar_url),
        auth_provider = COALESCE(VALUES(auth_provider), auth_provider),
        platform_source = COALESCE(VALUES(platform_source), platform_source),
        last_login_at = VALUES(last_login_at)
    `,
      [
        user.userId,
        user.email || null,
        user.name || null,
        user.googleSub || null,
        user.avatarUrl || null,
        user.authProvider || 'email',
        user.platformSource || 'android',
        user.lastLoginAt || now,
        now,
      ]
    );
  }

  public async getUser(userId: string): Promise<UserDirectoryRecord | null> {
    const [rows]: any = await this.pool.execute(
      'SELECT * FROM users_directory WHERE user_id = ?',
      [userId]
    );
    if (!rows || rows.length === 0) return null;
    const r = rows[0];
    return {
      userId: r.user_id,
      email: r.email,
      name: r.name,
      googleSub: r.google_sub,
      avatarUrl: r.avatar_url,
      authProvider: r.auth_provider,
      platformSource: r.platform_source,
      lastLoginAt: Number(r.last_login_at),
      createdAt: Number(r.created_at),
    };
  }

  public async searchUsers(
    query?: string,
    page: number = 1,
    limit: number = 20
  ): Promise<{ users: UserDirectoryRecord[]; total: number; page: number; limit: number }> {
    const offset = (page - 1) * limit;
    let sql = 'SELECT * FROM users_directory';
    let countSql = 'SELECT COUNT(*) as total FROM users_directory';
    const params: any[] = [];

    if (query && query.trim()) {
      const q = `%${query.trim()}%`;
      sql += ' WHERE user_id LIKE ? OR email LIKE ? OR name LIKE ?';
      countSql += ' WHERE user_id LIKE ? OR email LIKE ? OR name LIKE ?';
      params.push(q, q, q);
    }

    sql += ' ORDER BY last_login_at DESC LIMIT ? OFFSET ?';
    const [countRows]: any = await this.pool.execute(countSql, params);
    const total = Number(countRows[0]?.total || 0);

    const [rows]: any = await this.pool.execute(sql, [...params, limit, offset]);
    const users: UserDirectoryRecord[] = rows.map((r: any) => ({
      userId: r.user_id,
      email: r.email,
      name: r.name,
      googleSub: r.google_sub,
      avatarUrl: r.avatar_url,
      authProvider: r.auth_provider,
      platformSource: r.platform_source,
      lastLoginAt: Number(r.last_login_at),
      createdAt: Number(r.created_at),
    }));

    return { users, total, page, limit };
  }

  public async listCourses(): Promise<WebCourseRecord[]> {
    const [rows]: any = await this.pool.execute(
      'SELECT * FROM web_courses WHERE is_published = TRUE ORDER BY created_at DESC'
    );
    return rows.map((r: any) => ({
      id: r.id,
      title: r.title,
      slug: r.slug,
      description: r.description,
      modules: typeof r.modules === 'string' ? JSON.parse(r.modules) : r.modules || [],
      isPublished: Boolean(r.is_published),
      createdAt: Number(r.created_at),
    }));
  }

  public async getCourse(courseId: string): Promise<WebCourseRecord | null> {
    const [rows]: any = await this.pool.execute(
      'SELECT * FROM web_courses WHERE id = ? OR slug = ?',
      [courseId, courseId]
    );
    if (!rows || rows.length === 0) return null;
    const r = rows[0];
    return {
      id: r.id,
      title: r.title,
      slug: r.slug,
      description: r.description,
      modules: typeof r.modules === 'string' ? JSON.parse(r.modules) : r.modules || [],
      isPublished: Boolean(r.is_published),
      createdAt: Number(r.created_at),
    };
  }

  public async listArticles(category?: string): Promise<WebArticleRecord[]> {
    let sql = 'SELECT * FROM web_articles WHERE is_published = TRUE';
    const params: any[] = [];
    if (category) {
      sql += ' AND category = ?';
      params.push(category);
    }
    sql += ' ORDER BY created_at DESC';
    const [rows]: any = await this.pool.execute(sql, params);
    return rows.map((r: any) => ({
      id: r.id,
      title: r.title,
      slug: r.slug,
      category: r.category,
      content: r.content,
      readTimeMinutes: Number(r.read_time_minutes || 5),
      isPublished: Boolean(r.is_published),
      createdAt: Number(r.created_at),
    }));
  }

  public async createReferral(
    referrerUserId: string,
    referredUserId: string,
    referralCode: string
  ): Promise<ReferralRecord> {
    const id = `ref_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const now = Date.now();
    await this.pool.execute(
      `
      INSERT INTO referrals (id, referrer_user_id, referred_user_id, referral_code, status, reward_granted, created_at)
      VALUES (?, ?, ?, ?, 'QUALIFIED', FALSE, ?)
    `,
      [id, referrerUserId, referredUserId, referralCode, now]
    );
    return {
      id,
      referrerUserId,
      referredUserId,
      referralCode,
      status: 'QUALIFIED',
      rewardGranted: false,
      createdAt: now,
    };
  }

  public async getReferralSummary(userId: string): Promise<{
    referralCode: string;
    totalReferrals: number;
    qualifiedReferrals: number;
    rewardsGranted: number;
  }> {
    const [rows]: any = await this.pool.execute(
      `
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN status IN ('QUALIFIED', 'REWARDED') THEN 1 ELSE 0 END) as qualified,
        SUM(CASE WHEN reward_granted = TRUE THEN 1 ELSE 0 END) as rewarded
      FROM referrals WHERE referrer_user_id = ?
    `,
      [userId]
    );
    const r = rows[0] || {};
    return {
      referralCode: `SIKHO_${userId.substring(0, 6).toUpperCase()}`,
      totalReferrals: Number(r.total || 0),
      qualifiedReferrals: Number(r.qualified || 0),
      rewardsGranted: Number(r.rewarded || 0),
    };
  }

  public async getConfig(key: string): Promise<any | null> {
    const [rows]: any = await this.pool.execute(
      'SELECT config_value FROM app_config_and_banners WHERE config_key = ?',
      [key]
    );
    if (!rows || rows.length === 0) return null;
    const v = rows[0].config_value;
    return typeof v === 'string' ? JSON.parse(v) : v;
  }

  public async setConfig(key: string, value: any): Promise<void> {
    await this.pool.execute(
      `
      INSERT INTO app_config_and_banners (config_key, config_value, updated_at)
      VALUES (?, ?, ?)
      ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), updated_at = VALUES(updated_at)
    `,
      [key, JSON.stringify(value), Date.now()]
    );
  }
}

export function createMysqlService(mysqlUrl?: string): IMysqlService {
  if (
    process.env.NODE_TEST_CONTEXT ||
    process.env.NODE_ENV === 'test' ||
    process.env.SIKHO_TEST_MODE === 'true' ||
    !mysqlUrl ||
    !mysqlUrl.trim()
  ) {
    return new EmulatedMysqlService();
  }
  return new RealMysqlService(mysqlUrl);
}
