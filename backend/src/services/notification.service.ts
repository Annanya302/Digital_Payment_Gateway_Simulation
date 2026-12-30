import { v4 as uuidv4 } from 'uuid';
import { db, supabase } from '../config/database.js';
import { config } from '../config/env.js';
import { Notification, NotificationType } from '../types/models.js';

export class NotificationService {
  public async sendNotification(params: {
    userId: string;
    title: string;
    message: string;
    type: NotificationType;
    metadata?: Record<string, any>;
  }): Promise<Notification> {
    const notif: Notification = {
      notification_id: uuidv4(),
      user_id: params.userId,
      title: params.title,
      message: params.message,
      channel: 'IN_APP',
      type: params.type,
      read_status: false,
      metadata: params.metadata,
      sent_at: new Date().toISOString(),
    };

    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const { data, error } = await supabase.from('notifications').insert({
        notification_id: notif.notification_id,
        user_id: notif.user_id,
        title: notif.title,
        message: notif.message,
        channel: notif.channel,
        type: notif.type,
        read_status: notif.read_status,
        metadata: notif.metadata ?? {},
      }).select('*').single();
      if (error) throw { statusCode: 503, message: `Could not persist notification: ${error.message}` };
      return data as Notification;
    }
    return db.createNotification(notif);
  }

  public async getUserNotifications(userId: string): Promise<Notification[]> {
    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const { data, error } = await supabase.from('notifications').select('*').eq('user_id', userId).order('sent_at', { ascending: false });
      if (error) throw { statusCode: 503, message: `Could not read notifications: ${error.message}` };
      return (data ?? []) as Notification[];
    }
    return db.getNotificationsByUserId(userId);
  }

  public async markAsRead(notificationId: string, userId: string): Promise<boolean> {
    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const { error } = await supabase.from('notifications').update({ read_status: true }).eq('notification_id', notificationId).eq('user_id', userId);
      if (error) throw { statusCode: 503, message: `Could not update notification: ${error.message}` };
      return true;
    }
    return db.markNotificationAsRead(notificationId, userId);
  }

  public async markAllAsRead(userId: string): Promise<number> {
    if (config.nodeEnv !== 'test') {
      if (!supabase) throw { statusCode: 503, message: 'Supabase service database is unavailable' };
      const { count, error } = await supabase.from('notifications').update({ read_status: true }, { count: 'exact' }).eq('user_id', userId).eq('read_status', false);
      if (error) throw { statusCode: 503, message: `Could not update notifications: ${error.message}` };
      return count ?? 0;
    }
    return db.markAllNotificationsAsRead(userId);
  }
}

export const notificationService = new NotificationService();
