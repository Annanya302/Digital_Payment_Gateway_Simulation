import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';

const envCandidates = [
  path.resolve(process.cwd(), '.env'),
  path.resolve(process.cwd(), 'backend', '.env'),
  path.resolve(process.cwd(), '..', '.env'),
  path.resolve(process.cwd(), '..', 'backend', '.env'),
];
const envFile = envCandidates.find((candidate) => fs.existsSync(candidate));
if (envFile) {
  dotenv.config({ path: envFile });
}

const nodeEnv = process.env.NODE_ENV || 'development';
const jwtSecret = process.env.JWT_SECRET ||
  (nodeEnv === 'test' ? 'test-only-secret-not-for-production' : '');

if (!jwtSecret && nodeEnv === 'production') {
  throw new Error('JWT_SECRET is required when NODE_ENV=production');
}

export const config = {
  port: parseInt(process.env.PORT || '5000', 10),
  nodeEnv,
  jwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '24h',
  supabaseUrl: process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '',
  supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:3000',
  defaultWalletBalance: 0.0, // New accounts start with ₹0 per specification
  maxDailyTransactionLimit: 50000.0,
  maxSingleTransactionLimit: 25000.0,
};
