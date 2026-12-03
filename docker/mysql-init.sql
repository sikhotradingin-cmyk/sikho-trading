-- docker/mysql-init.sql
-- MySQL 8.0 Initialization Schema for sikhotrading.in Web Platform & User Directory

CREATE DATABASE IF NOT EXISTS sikho_trading_web CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE sikho_trading_web;

-- 1. Synced Global User Directory (Android + Web users)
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Educational Trading Courses
CREATE TABLE IF NOT EXISTS web_courses (
  id VARCHAR(128) PRIMARY KEY,
  title VARCHAR(255) NOT NULL,
  slug VARCHAR(255) UNIQUE NOT NULL,
  description TEXT,
  modules JSON,
  is_published BOOLEAN DEFAULT TRUE,
  created_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Market Articles & Trading Guides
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. User Referrals & Rewards
CREATE TABLE IF NOT EXISTS referrals (
  id VARCHAR(128) PRIMARY KEY,
  referrer_user_id VARCHAR(128) NOT NULL,
  referred_user_id VARCHAR(128) NOT NULL,
  referral_code VARCHAR(64) NOT NULL,
  status VARCHAR(32) DEFAULT 'PENDING',
  reward_granted BOOLEAN DEFAULT FALSE,
  created_at BIGINT NOT NULL,
  INDEX idx_referrer (referrer_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Dynamic App Banners & Version Policies
CREATE TABLE IF NOT EXISTS app_config_and_banners (
  config_key VARCHAR(128) PRIMARY KEY,
  config_value JSON NOT NULL,
  updated_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Seed Initial Educational Content
INSERT IGNORE INTO web_courses (id, title, slug, description, modules, is_published, created_at)
VALUES (
  'course-1',
  'Mastering Price Action & Candlestick Patterns on NSE/BSE',
  'mastering-price-action',
  'Complete guide for Indian retail traders: multi-timeframe analysis, support/resistance, and risk discipline.',
  JSON_ARRAY(
    JSON_OBJECT('id', 'm1', 'title', 'Indian Market Structure & Timings', 'durationMinutes', 20),
    JSON_OBJECT('id', 'm2', 'title', 'Candlestick Patterns & High Probability Setups', 'durationMinutes', 40),
    JSON_OBJECT('id', 'm3', 'title', 'Risk-to-Reward and Position Sizing', 'durationMinutes', 30)
  ),
  TRUE,
  UNIX_TIMESTAMP() * 1000
);

INSERT IGNORE INTO web_articles (id, title, slug, category, content, read_time_minutes, is_published, created_at)
VALUES (
  'art-1',
  'The Golden Rules of Risk Management in Futures & Options (F&O)',
  'rules-of-fno-risk-management',
  'F&O',
  '1. Never risk more than 2% of capital per trade.\n2. Always place Stop-Loss orders immediately upon entry.\n3. Avoid buying deep OTM options on expiry day.',
  6,
  TRUE,
  UNIX_TIMESTAMP() * 1000
);
