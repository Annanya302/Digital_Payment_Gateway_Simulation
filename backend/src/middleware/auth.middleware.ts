import { Request, Response, NextFunction } from 'express';
import { verifyToken, TokenPayload } from '../utils/jwt.js';
import { db, supabase } from '../config/database.js';
import { config } from '../config/env.js';

export interface AuthenticatedRequest extends Request {
  user?: TokenPayload & { status: string };
}

export async function authenticate(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      success: false,
      message: 'Authentication token missing or malformed',
    });
    return;
  }

  const token = authHeader.split(' ')[1];

  try {
    const payload = verifyToken(token);
    let user: any = null;
    if (config.nodeEnv === 'test') {
      user = db.findUserById(payload.userId);
    } else if (supabase) {
      const { data, error } = await supabase
        .from('users')
        .select('user_id,status')
        .eq('user_id', payload.userId)
        .maybeSingle();
      if (error) throw error;
      user = data;
    }

    if (!user) {
      res.status(401).json({
        success: false,
        message: 'User belonging to this token no longer exists',
      });
      return;
    }

    if (user.status !== 'active') {
      res.status(403).json({
        success: false,
        message: `Account is ${user.status}. Please contact support.`,
      });
      return;
    }

    req.user = {
      ...payload,
      status: user.status,
    };

    next();
  } catch (error) {
    res.status(401).json({
      success: false,
      message: 'Invalid or expired authentication token',
    });
  }
}
