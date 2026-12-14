import { storage } from '../storage';
import type { WorkOrder, JobCard, User } from '@shared/schema';
import { whatsappService } from './whatsapp-service';
import { emailService } from './email-service';
import { logNotification, type NotificationContext } from './notificationLog';
import * as notifyEngine from './notify/engine';

// Derive log context (event type + related entity) from a notification payload's data blob.
function contextFromPayload(userId: string, payload: NotificationPayload, user?: { name?: string } | null): NotificationContext {
  const data = payload.data || {};
  const relatedEntityId = data.jobCardId || data.workOrderId || data.payoutId || undefined;
  const relatedEntityType = data.jobCardId ? 'job_card' : data.workOrderId ? 'work_order' : data.payoutId ? 'payout' : undefined;
  return {
    recipientUserId: userId,
    recipientName: user?.name,
    eventType: data.type || payload.type,
    relatedEntityType,
    relatedEntityId,
  };
}

export interface NotificationPayload {
  title: string;
  message: string;
  type: 'INFO' | 'SUCCESS' | 'WARNING' | 'ERROR';
  data?: any;
}

interface NotificationChannel {
  email?: boolean;
  sms?: boolean;
  push?: boolean;
}

export class NotificationService {
  /**
   * Get the base URL for the application
   * Priority: Custom domain > Replit domain > localhost
   */
  private getBaseUrl(): string {
    // 1. Use custom production domain if set
    if (process.env.PRODUCTION_URL) {
      return process.env.PRODUCTION_URL;
    }
    
    // 2. Use Replit deployment domain
    if (process.env.REPLIT_DEV_DOMAIN) {
      return `https://${process.env.REPLIT_DEV_DOMAIN}`;
    }
    
    // 3. Fall back to localhost for local development
    return process.env.FRONTEND_URL || 'http://localhost:5000';
  }

  async sendNotification(
    userId: string,
    channel: 'EMAIL' | 'SMS' | 'PUSH' | 'WHATSAPP',
    payload: NotificationPayload
  ): Promise<void> {
    try {
      // Each channel handler persists its own notification_logs row (email/whatsapp/sms at the
      // transport layer; push directly below), so there's no separate pre-send record here.
      await this.processNotificationByChannel(channel, userId, payload);
      
      console.log(`✓ Notification sent to user ${userId} via ${channel}:`, payload.title);
    } catch (error) {
      console.error(`✗ Failed to send ${channel} notification to user ${userId}:`, error);
      throw error;
    }
  }

  async sendBulkNotification(
    userIds: string[],
    channel: 'EMAIL' | 'SMS' | 'PUSH' | 'WHATSAPP',
    payload: NotificationPayload
  ): Promise<void> {
    const promises = userIds.map(userId => 
      this.sendNotification(userId, channel, payload)
    );
    
    await Promise.allSettled(promises);
  }

  private async processNotificationByChannel(
    channel: 'EMAIL' | 'SMS' | 'PUSH' | 'WHATSAPP',
    userId: string,
    payload: NotificationPayload
  ): Promise<void> {
    switch (channel) {
      case 'EMAIL':
        await this.sendEmail(userId, payload);
        break;
      case 'SMS':
        await this.sendSMS(userId, payload);
        break;
      case 'PUSH':
        await this.sendPushNotification(userId, payload);
        break;
      case 'WHATSAPP':
        await this.sendWhatsApp(userId, payload);
        break;
    }
  }

  private async sendEmail(userId: string, payload: NotificationPayload): Promise<void> {
    try {
      const user = await storage.getUser(userId);
      if (!user || !user.email) {
        console.warn(`⚠️ Cannot send email to user ${userId}: No email address found`);
        return;
      }

      // Send email using the email service (always uses noreply@p91india.com)
      const success = await emailService.sendEmail({
        to: user.email,
        subject: payload.title,
        html: this.formatEmailHTML(payload),
        text: payload.message,
        context: contextFromPayload(userId, payload, user),
      });

      if (success) {
        console.log(`✅ Email notification sent to ${user.email}`);
      } else {
        console.error(`❌ Failed to send email notification to ${user.email}`);
      }
    } catch (error) {
      console.error(`❌ Error sending email to user ${userId}:`, error);
    }
  }

  private formatEmailHTML(payload: NotificationPayload): string {
    const bgColor = {
      'INFO': '#3b82f6',
      'SUCCESS': '#10b981',
      'WARNING': '#f59e0b',
      'ERROR': '#ef4444'
    }[payload.type] || '#3b82f6';

    return `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; margin: 0; padding: 20px; }
          .container { max-width: 600px; margin: 0 auto; background: #fff; border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,0.1); }
          .header { background: ${bgColor}; color: white; padding: 20px; border-radius: 8px 8px 0 0; }
          .content { padding: 30px; }
          .footer { background: #f1f5f9; padding: 20px; border-radius: 0 0 8px 8px; text-align: center; color: #64748b; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h1 style="margin: 0;">${payload.title}</h1>
          </div>
          <div class="content">
            <p>${payload.message}</p>
          </div>
          <div class="footer">
            <p>Pulse VAS - Professional Paint Protection Film Services</p>
          </div>
        </div>
      </body>
      </html>
    `;
  }

  private async sendSMS(userId: string, payload: NotificationPayload): Promise<void> {
    // SMS service integration would go here
    // Example with Twilio, AWS SNS, etc.
    if (process.env.TWILIO_ACCOUNT_SID) {
      // TODO: Implement actual SMS sending
      console.log(`📱 SMS notification sent to user ${userId}`);
    }
  }

  private async sendPushNotification(userId: string, payload: NotificationPayload): Promise<void> {
    // "Push" is realised as an in-app notification: we persist a row keyed to the recipient user,
    // which is what the Header bell reads (unread while read_at is null). If FCM is ever wired up,
    // the actual device push would go here too.
    try {
      const user = await storage.getUser(userId).catch(() => null);
      await logNotification({
        channel: 'PUSH',
        status: 'SENT',
        recipient: user?.email || user?.phone || userId,
        provider: process.env.FIREBASE_SERVER_KEY ? 'FCM' : 'IN_APP',
        subject: payload.title,
        bodyPreview: payload.message,
        payloadJson: payload,
        ...contextFromPayload(userId, payload, user),
      });
    } catch (error) {
      console.error(`❌ Failed to record push notification for user ${userId}:`, error);
    }
  }

  private async sendWhatsApp(userId: string, payload: NotificationPayload): Promise<void> {
    try {
      const user = await storage.getUser(userId);
      if (!user || !user.phone) {
        console.warn(`⚠️ Cannot send WhatsApp to user ${userId}: No phone number found`);
        return;
      }

      const formattedPhone = whatsappService.formatPhoneNumber(user.phone);
      const message = `*${payload.title}*\n\n${payload.message}`;

      await whatsappService.sendMessage(
        { to: formattedPhone, type: 'text', text: { body: message } },
        contextFromPayload(userId, payload, user),
      );
      console.log(`📱 WhatsApp notification sent to user ${userId} at ${formattedPhone}`);
    } catch (error) {
      console.error(`❌ Failed to send WhatsApp notification to user ${userId}:`, error);
      throw error;
    }
  }

  // Work Order Notifications
  async sendWorkOrderCreated(workOrder: WorkOrder): Promise<void> {
    // Notification engine owns this event now (NOTIFY_ENGINE=legacy restores the old path).
    if (notifyEngine.isEnabled()) { notifyEngine.signal('work_order', workOrder.id); return; }
    const user = await storage.getUser(workOrder.createdByUserId);
    if (!user) return;

    await this.sendNotification(user.id, 'PUSH', {
      title: 'Work Order Created',
      message: `Work order ${workOrder.id.slice(0, 8)} has been created successfully.`,
      type: 'INFO',
      data: { workOrderId: workOrder.id, type: 'work_order_created' }
    });

    // Notify relevant stakeholders
    await this.notifyStakeholders('work_order_created', workOrder);
  }

  async sendWorkOrderSubmitted(workOrder: WorkOrder): Promise<void> {
    // Notification engine owns this event now (NOTIFY_ENGINE=legacy restores the old path).
    if (notifyEngine.isEnabled()) { notifyEngine.signal('work_order', workOrder.id); return; }
    const admins = await this.getUsersByRole(
      ['OEM_ADMIN', 'DEALERSHIP_ADMIN'], 
      {
        oemId: workOrder.oemId,
        dealershipId: workOrder.dealershipId
      }
    );

    const payload: NotificationPayload = {
      title: 'Work Order Submitted',
      message: `Work order ${workOrder.id.slice(0, 8)} has been submitted for assignment.`,
      type: 'INFO',
      data: { workOrderId: workOrder.id, type: 'work_order_submitted' }
    };

    await this.sendBulkNotification(
      admins.map(admin => admin.id), 
      'EMAIL', 
      payload
    );
  }

  async sendWorkOrderAssigned(workOrder: WorkOrder, partnerId: string): Promise<void> {
    // Notification engine owns this event now (NOTIFY_ENGINE=legacy restores the old path).
    if (notifyEngine.isEnabled()) { notifyEngine.signal('work_order', workOrder.id); return; }
    const partnerMembers = await this.getPartnerMembers(partnerId);
    
    const payload: NotificationPayload = {
      title: 'New Job Assignment',
      message: `A new PPF installation job has been assigned to your team. Please acknowledge within 2 hours.`,
      type: 'WARNING',
      data: { 
        workOrderId: workOrder.id, 
        jobCardId: workOrder.assignedJobCardId,
        type: 'job_assigned',
        priority: 'high'
      }
    };

    await this.sendBulkNotification(
      partnerMembers.map(member => member.userId), 
      'PUSH', 
      payload
    );

    // Also send SMS for urgent notifications
    await this.sendBulkNotification(
      partnerMembers.map(member => member.userId), 
      'SMS', 
      {
        ...payload,
        message: `URGENT: New PPF job assigned. Please acknowledge in Pulse VAS app within 2 hours.`
      }
    );
  }

  // Job Card Notifications
  // 1. Job Card Created - Send WhatsApp & Email to Assigned Partner
  async sendJobCardCreated(jobCard: JobCard): Promise<void> {
    // Notification engine owns this event now (NOTIFY_ENGINE=legacy restores the old path).
    if (notifyEngine.isEnabled()) { notifyEngine.signal('job_card', jobCard.id); return; }
    const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
    if (!workOrder) return;

    // Get partner information
    const partner = await storage.getPartner(jobCard.partnerId);
    if (!partner) {
      console.warn(`⚠️ Partner ${jobCard.partnerId} not found`);
      return;
    }

    // Get related entities for display
    const [showroom, vehicleModel, service] = await Promise.all([
      storage.getShowroom(workOrder.showroomId),
      storage.getVehicleModel(workOrder.vehicleModelId),
      storage.getService(workOrder.serviceId)
    ]);

    const jobCardLink = `${this.getBaseUrl()}/job-cards/${jobCard.id}`;
    const vehicleInfo = `${vehicleModel?.modelName || 'Unknown'} - ${workOrder.regNo || workOrder.customerName}`;
    const vehicleDetails = `${vehicleModel?.modelName || 'Vehicle'} ${workOrder.regNo ? '- ' + workOrder.regNo : ''}`;

    // 📱 Send WhatsApp notification to partner (if phone available)
    if (partner.phone) {
      try {
        await whatsappService.sendJobCardCreated(
          whatsappService.formatPhoneNumber(partner.phone),
          partner.displayName,
          jobCard.id.slice(0, 8),
          vehicleInfo,
          showroom?.name || 'Unknown Location',
          service?.name || 'Unknown Service',
          jobCardLink
        );
        console.log(`✅ WhatsApp (Job Created) sent to partner ${partner.displayName}`);
      } catch (error) {
        console.error(`❌ Failed to send WhatsApp notification for job card creation:`, error);
      }
    }

    // ✉️ Send Email notification to partner admin users & partner contact email using proper template
    try {
      const emailList: string[] = [];
      
      // Add partner contact email if available
      if (partner.email) {
        emailList.push(partner.email);
      }
      
      // Add partner admin user emails
      const partnerAdmins = await this.getPartnerMembers(jobCard.partnerId);
      for (const admin of partnerAdmins) {
        const user = await storage.getUser(admin.userId);
        if (user?.email && !emailList.includes(user.email)) {
          emailList.push(user.email);
        }
      }

      // Get OEM and Dealership names
      const [oem, dealership] = await Promise.all([
        storage.getOem(workOrder.oemId),
        storage.getDealership(workOrder.dealershipId)
      ]);

      // Send proper job card created email template with all details, logo and button
      for (const email of emailList) {
        await emailService.sendJobCardCreatedNotification(email, {
          jobCardId: jobCard.id.slice(0, 8),
          workOrderNumber: `WO-${workOrder.id.slice(0, 8)}`,
          vehicleDetails: vehicleDetails,
          assignedTo: partner.displayName,
          serviceName: service?.name || undefined,
          customerName: workOrder.customerName,
          showroomName: showroom?.name || undefined,
          dealershipName: dealership?.name || undefined,
          oemName: oem?.name || undefined,
          jobCardLink: jobCardLink
        });
      }
      console.log(`📧 Email (Job Created) with logo, button, and full details sent to ${emailList.length} recipients: ${emailList.join(', ')}`);
    } catch (error) {
      console.error(`❌ Failed to send email notification for job card creation:`, error);
    }
  }

  // 2. Job Card Completed (Status: APPROVED) - Send WhatsApp to Order Placer
  async sendJobCardCompleted(jobCard: JobCard): Promise<void> {
    // Notification engine owns this event now (NOTIFY_ENGINE=legacy restores the old path).
    if (notifyEngine.isEnabled()) { notifyEngine.signal('job_card', jobCard.id); return; }
    console.log(`🔔 sendJobCardCompleted called for job card ${jobCard.id}`);
    
    const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
    if (!workOrder) {
      console.warn(`⚠️ No work order found for job card ${jobCard.id}`);
      return;
    }

    console.log(`📋 Work order found: ${workOrder.id}, created by: ${workOrder.createdByUserId}`);

    // Get the user who placed the order
    const orderPlacer = await storage.getUser(workOrder.createdByUserId);
    if (!orderPlacer) {
      console.warn(`⚠️ Order placer user not found: ${workOrder.createdByUserId}`);
      return;
    }
    
    if (!orderPlacer.phone) {
      console.warn(`⚠️ No phone for order placer ${orderPlacer.name} (${orderPlacer.email})`);
      return;
    }

    console.log(`👤 Order placer: ${orderPlacer.name}, phone: ${orderPlacer.phone}`);

    // Get related entities
    const [partner, vehicleModel] = await Promise.all([
      storage.getPartner(jobCard.partnerId),
      storage.getVehicleModel(workOrder.vehicleModelId)
    ]);
    
    if (!partner) {
      console.warn(`⚠️ Partner not found: ${jobCard.partnerId}`);
      return;
    }

    console.log(`🏢 Partner: ${partner.displayName}`);

    // Send WhatsApp notification to order placer
    try {
      const jobCardLink = `${this.getBaseUrl()}/job-cards/${jobCard.id}`;
      const vehicleInfo = `${vehicleModel?.modelName || 'Unknown'} - ${workOrder.regNo || workOrder.customerName}`;
      
      console.log(`📱 Attempting to send WhatsApp to ${orderPlacer.phone}...`);
      
      await whatsappService.sendJobCardCompleted(
        whatsappService.formatPhoneNumber(orderPlacer.phone),
        orderPlacer.name,
        jobCard.id.slice(0, 8),
        vehicleInfo,
        partner.displayName,
        jobCardLink
      );
      
      console.log(`✅ WhatsApp (Job Completed) sent to order placer ${orderPlacer.name}`);
    } catch (error) {
      console.error(`❌ Failed to send WhatsApp completion notification:`, error);
    }
  }

  async sendJobCardAcknowledged(jobCard: JobCard): Promise<void> {
    // Notification engine owns this event now (NOTIFY_ENGINE=legacy restores the old path).
    if (notifyEngine.isEnabled()) { notifyEngine.signal('job_card', jobCard.id); return; }
    const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
    if (!workOrder) return;

    const showroomManagers = await this.getUsersByRole(
      ['SHOWROOM_MANAGER'], 
      { showroomId: workOrder.showroomId }
    );

    await this.sendBulkNotification(
      showroomManagers.map(manager => manager.id),
      'PUSH',
      {
        title: 'Job Acknowledged',
        message: `Partner has acknowledged job ${jobCard.id.slice(0, 8)} and will schedule it soon.`,
        type: 'SUCCESS',
        data: { jobCardId: jobCard.id, workOrderId: workOrder.id, type: 'job_acknowledged' }
      }
    );
  }

  async sendJobCardScheduled(jobCard: JobCard): Promise<void> {
    // Notification engine owns this event now (NOTIFY_ENGINE=legacy restores the old path).
    if (notifyEngine.isEnabled()) { notifyEngine.signal('job_card', jobCard.id); return; }
    const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
    if (!workOrder) return;

    const showroomManagers = await this.getUsersByRole(
      ['SHOWROOM_MANAGER'], 
      { showroomId: workOrder.showroomId }
    );

    const scheduledDate = jobCard.scheduledAt 
      ? new Date(jobCard.scheduledAt).toLocaleDateString('en-IN', {
          weekday: 'long',
          year: 'numeric',
          month: 'long',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit'
        })
      : 'Unknown';

    await this.sendBulkNotification(
      showroomManagers.map(manager => manager.id),
      'EMAIL',
      {
        title: 'Job Scheduled',
        message: `PPF installation for job ${jobCard.id.slice(0, 8)} has been scheduled for ${scheduledDate}.`,
        type: 'INFO',
        data: { 
          jobCardId: jobCard.id, 
          scheduledAt: jobCard.scheduledAt,
          type: 'job_scheduled'
        }
      }
    );
  }

  async sendJobCardStarted(jobCard: JobCard): Promise<void> {
    // Notification engine owns this event now (NOTIFY_ENGINE=legacy restores the old path).
    if (notifyEngine.isEnabled()) { notifyEngine.signal('job_card', jobCard.id); return; }
    const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
    if (!workOrder) return;

    const showroomManagers = await this.getUsersByRole(
      ['SHOWROOM_MANAGER'], 
      { showroomId: workOrder.showroomId }
    );

    await this.sendBulkNotification(
      showroomManagers.map(manager => manager.id),
      'PUSH',
      {
        title: 'Installation Started',
        message: `PPF installation work has started for job ${jobCard.id.slice(0, 8)}.`,
        type: 'INFO',
        data: { jobCardId: jobCard.id, type: 'job_started' }
      }
    );
  }

  // 3. Job Card Pending Approval - Send WhatsApp to Order Placer
  async sendJobCardPendingApproval(jobCard: JobCard): Promise<void> {
    // Notification engine owns this event now (NOTIFY_ENGINE=legacy restores the old path).
    if (notifyEngine.isEnabled()) { notifyEngine.signal('job_card', jobCard.id); return; }
    const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
    if (!workOrder) return;

    // Get the user who placed the order
    const orderPlacer = await storage.getUser(workOrder.createdByUserId);
    if (!orderPlacer || !orderPlacer.phone) {
      console.warn(`⚠️ No phone for order placer ${workOrder.createdByUserId}`);
      return;
    }

    // Get related entities
    const [partner, vehicleModel] = await Promise.all([
      storage.getPartner(jobCard.partnerId),
      storage.getVehicleModel(workOrder.vehicleModelId)
    ]);
    if (!partner) return;

    // Send WhatsApp notification to order placer
    try {
      const jobCardLink = `${this.getBaseUrl()}/job-cards/${jobCard.id}`;
      const vehicleInfo = `${vehicleModel?.modelName || 'Unknown'} - ${workOrder.regNo || workOrder.customerName}`;
      
      await whatsappService.sendJobCardPendingApproval(
        whatsappService.formatPhoneNumber(orderPlacer.phone),
        orderPlacer.name,
        jobCard.id.slice(0, 8),
        vehicleInfo,
        partner.displayName,
        jobCardLink
      );
      
      console.log(`✅ WhatsApp (Pending Approval) sent to order placer ${orderPlacer.name}`);
    } catch (error) {
      console.error(`❌ Failed to send WhatsApp pending approval notification:`, error);
    }
  }

  // 4. Job Card Approved - Send WhatsApp to Assigned Partner
  async sendJobCardApproved(jobCard: JobCard): Promise<void> {
    // Notification engine owns this event now (NOTIFY_ENGINE=legacy restores the old path).
    if (notifyEngine.isEnabled()) { notifyEngine.signal('job_card', jobCard.id); return; }
    const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
    if (!workOrder) return;

    // Get partner and vehicle information
    const [partner, vehicleModel] = await Promise.all([
      storage.getPartner(jobCard.partnerId),
      storage.getVehicleModel(workOrder.vehicleModelId)
    ]);

    if (!partner || !partner.phone) {
      console.warn(`⚠️ No contact phone for partner ${jobCard.partnerId}`);
      return;
    }

    // Send WhatsApp notification to partner
    try {
      const jobCardLink = `${this.getBaseUrl()}/job-cards/${jobCard.id}`;
      const vehicleInfo = `${vehicleModel?.modelName || 'Unknown'} - ${workOrder.regNo || workOrder.customerName}`;
      
      // Calculate payout amount from billing value (if available)
      const payoutAmount = jobCard.billingValue?.toString() || '0';
      
      await whatsappService.sendJobCardApproved(
        whatsappService.formatPhoneNumber(partner.phone),
        partner.displayName,
        jobCard.id.slice(0, 8),
        vehicleInfo,
        payoutAmount,
        jobCardLink
      );
      
      console.log(`✅ WhatsApp (Job Approved) sent to partner ${partner.displayName}`);
    } catch (error) {
      console.error(`❌ Failed to send WhatsApp approval notification:`, error);
    }
  }

  // 5. Job Card Rejected - Send WhatsApp to Assigned Partner
  async sendJobCardRejected(jobCard: JobCard): Promise<void> {
    // Notification engine owns this event now (NOTIFY_ENGINE=legacy restores the old path).
    if (notifyEngine.isEnabled()) { notifyEngine.signal('job_card', jobCard.id); return; }
    const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
    if (!workOrder) return;

    // Get partner and vehicle information
    const [partner, vehicleModel] = await Promise.all([
      storage.getPartner(jobCard.partnerId),
      storage.getVehicleModel(workOrder.vehicleModelId)
    ]);

    if (!partner || !partner.phone) {
      console.warn(`⚠️ No contact phone for partner ${jobCard.partnerId}`);
      return;
    }

    // Send WhatsApp notification to partner
    try {
      const jobCardLink = `${this.getBaseUrl()}/job-cards/${jobCard.id}`;
      const vehicleInfo = `${vehicleModel?.modelName || 'Unknown'} - ${workOrder.regNo || workOrder.customerName}`;
      
      // Use rework reason as rejection reason (or partnerRemarks for general feedback)
      const rejectionReason = jobCard.reworkReason || jobCard.partnerRemarks || 'Not specified';
      
      await whatsappService.sendJobCardRejected(
        whatsappService.formatPhoneNumber(partner.phone),
        partner.displayName,
        jobCard.id.slice(0, 8),
        vehicleInfo,
        rejectionReason,
        jobCardLink
      );
      
      console.log(`✅ WhatsApp (Job Rejected) sent to partner ${partner.displayName}`);
    } catch (error) {
      console.error(`❌ Failed to send WhatsApp rejection notification:`, error);
    }
  }

  async sendJobCardReworkRequested(jobCard: JobCard): Promise<void> {
    // Notification engine owns this event now (NOTIFY_ENGINE=legacy restores the old path).
    if (notifyEngine.isEnabled()) { notifyEngine.signal('job_card', jobCard.id); return; }
    const partnerMembers = await this.getPartnerMembers(jobCard.partnerId);
    
    await this.sendBulkNotification(
      partnerMembers.map(member => member.userId),
      'EMAIL',
      {
        title: 'Rework Required',
        message: `Rework has been requested for job ${jobCard.id.slice(0, 8)}. Please review the feedback and proceed accordingly.`,
        type: 'WARNING',
        data: { 
          jobCardId: jobCard.id, 
          reason: jobCard.reworkReason,
          type: 'rework_requested'
        }
      }
    );
  }

  // 6. Job Card Assigned to Installer Team Member - Send WhatsApp & Email
  async sendJobCardAssignedToInstaller(jobCard: JobCard, installerId: string): Promise<void> {
    // Notification engine owns this event now (NOTIFY_ENGINE=legacy restores the old path).
    if (notifyEngine.isEnabled()) { notifyEngine.signal('job_card', jobCard.id); return; }
    const workOrder = await storage.getWorkOrder(jobCard.workOrderId);
    if (!workOrder) return;

    // Get installer user, partner, and other details
    const [installer, partner, showroom, vehicleModel, service, oem, dealership] = await Promise.all([
      storage.getUser(installerId),
      storage.getPartner(jobCard.partnerId),
      storage.getShowroom(workOrder.showroomId),
      storage.getVehicleModel(workOrder.vehicleModelId),
      storage.getService(workOrder.serviceId),
      storage.getOem(workOrder.oemId),
      storage.getDealership(workOrder.dealershipId)
    ]);

    if (!installer || !partner) {
      console.warn(`⚠️ Installer or partner not found`);
      return;
    }

    const jobCardLink = `${this.getBaseUrl()}/job-cards/${jobCard.id}`;
    const vehicleDetails = `${vehicleModel?.modelName || 'Vehicle'} ${workOrder.regNo ? '- ' + workOrder.regNo : ''}`;

    // 📱 Send WhatsApp notification to installer (if phone available)
    if (installer.phone) {
      try {
        await whatsappService.sendJobCardCreated(
          whatsappService.formatPhoneNumber(installer.phone),
          installer.name,
          jobCard.id.slice(0, 8),
          vehicleDetails,
          showroom?.name || 'Showroom',
          service?.name || 'PPF Installation',
          jobCardLink
        );
        console.log(`✅ WhatsApp (Job Assigned to Installer) sent to ${installer.name}`);
      } catch (error) {
        console.error(`❌ Failed to send WhatsApp notification to installer:`, error);
      }
    }

    // ✉️ Send Email notification to installer
    if (installer.email) {
      try {
        await emailService.sendJobCardCreatedNotification(installer.email, {
          jobCardId: jobCard.id.slice(0, 8),
          workOrderNumber: `WO-${workOrder.id.slice(0, 8)}`,
          vehicleDetails: vehicleDetails,
          assignedTo: installer.name,
          serviceName: service?.name || undefined,
          customerName: workOrder.customerName,
          showroomName: showroom?.name || undefined,
          dealershipName: dealership?.name || undefined,
          oemName: oem?.name || undefined,
          jobCardLink: jobCardLink
        });
        console.log(`📧 Email (Job Assigned to Installer) sent to ${installer.email}`);
      } catch (error) {
        console.error(`❌ Failed to send email notification to installer:`, error);
      }
    }
  }

  // Pending job-card reminder — nudges one responsible recipient across all three
  // channels (in-app bell, email, WhatsApp). The `data.type = 'job_card_reminder'`
  // tag drives both the bell deep-link (relatedEntityId = job card) and the
  // once-per-day dedup check in the reminder sweep.
  async sendJobCardPendingReminder(jobCard: JobCard, recipientUserId: string): Promise<void> {
    // Notification engine owns this event now (NOTIFY_ENGINE=legacy restores the old path).
    if (notifyEngine.isEnabled()) { /* replaced by the engine's daily digest */ return; }
    const workOrder = jobCard.workOrderId ? await storage.getWorkOrder(jobCard.workOrderId).catch(() => null) : null;
    const vehicleModel = workOrder?.vehicleModelId
      ? await storage.getVehicleModel(workOrder.vehicleModelId).catch(() => null)
      : null;

    const jobCardCode = `JC-${jobCard.id.slice(-6)}`;
    const vehicleName = vehicleModel?.modelName || workOrder?.vehicleModelName || 'Vehicle';
    const vehicleDetails = `${vehicleName}${workOrder?.regNo ? ' - ' + workOrder.regNo : ''}`;
    const statusLabel = (jobCard.status || 'PENDING').replace(/_/g, ' ');
    const jobCardLink = `${this.getBaseUrl()}/job-cards/${jobCard.id}`;

    const payload: NotificationPayload = {
      title: `Reminder: Job Card ${jobCardCode} pending action`,
      message:
        `Job Card ${jobCardCode} (${vehicleDetails}) is still at status "${statusLabel}" and has not been completed. ` +
        `Please take the next action.\n\n${jobCardLink}`,
      type: 'WARNING',
      data: { jobCardId: jobCard.id, type: 'job_card_reminder' },
    };

    // Deliver across all three channels; a failure on one channel must not block the others.
    await Promise.allSettled([
      this.sendNotification(recipientUserId, 'PUSH', payload),
      this.sendNotification(recipientUserId, 'EMAIL', payload),
      this.sendNotification(recipientUserId, 'WHATSAPP', payload),
    ]);
  }

  // SLA Alerts
  async sendSLAAlert(
    type: 'ACK_OVERDUE' | 'SCHEDULE_OVERDUE' | 'COMPLETION_OVERDUE' | 'APPROVAL_OVERDUE', 
    entityId: string, 
    overdueDuration: string
  ): Promise<void> {
    // Notification engine owns this event now (NOTIFY_ENGINE=legacy restores the old path).
    if (notifyEngine.isEnabled()) { notifyEngine.signal('job_card', entityId); return; }
    let targetUsers: User[] = [];
    let alertData: NotificationPayload;

    switch (type) {
      case 'ACK_OVERDUE':
        const jobCard = await storage.getJobCard(entityId);
        if (jobCard) {
          const partnerMembers = await this.getPartnerMembers(jobCard.partnerId);
          targetUsers = partnerMembers.map(member => ({ id: member.userId } as User));
          
          alertData = {
            title: '🚨 SLA Alert: Acknowledgment Overdue',
            message: `Job acknowledgment is overdue by ${overdueDuration}. Please acknowledge immediately to avoid penalties.`,
            type: 'ERROR',
            data: { 
              entityId, 
              type: 'ack_overdue', 
              overdueDuration,
              priority: 'critical'
            }
          };
        }
        break;

      case 'COMPLETION_OVERDUE':
        const overdueJobCard = await storage.getJobCard(entityId);
        if (overdueJobCard) {
          const partnerMembers = await this.getPartnerMembers(overdueJobCard.partnerId);
          targetUsers = partnerMembers.map(member => ({ id: member.userId } as User));
          
          alertData = {
            title: '⏰ SLA Alert: Completion Overdue',
            message: `Job completion is overdue by ${overdueDuration}. Please complete the work immediately.`,
            type: 'ERROR',
            data: { 
              entityId, 
              type: 'completion_overdue', 
              overdueDuration,
              priority: 'critical'
            }
          };
        }
        break;

      case 'APPROVAL_OVERDUE':
        const pendingJobCard = await storage.getJobCard(entityId);
        if (pendingJobCard) {
          const workOrder = await storage.getWorkOrder(pendingJobCard.workOrderId);
          if (workOrder) {
            const showroomManagers = await this.getUsersByRole(
              ['SHOWROOM_MANAGER'], 
              { showroomId: workOrder.showroomId }
            );
            targetUsers = showroomManagers;
            
            alertData = {
              title: '⏳ SLA Alert: Approval Overdue',
              message: `Job approval is overdue by ${overdueDuration}. Please review and approve immediately.`,
              type: 'ERROR',
              data: { 
                entityId, 
                type: 'approval_overdue', 
                overdueDuration,
                priority: 'critical'
              }
            };
          }
        }
        break;

      default:
        console.warn(`Unknown SLA alert type: ${type}`);
        return;
    }

    if (targetUsers.length > 0 && alertData!) {
      // Send both SMS and Push for critical SLA alerts
      await this.sendBulkNotification(
        targetUsers.map(user => user.id),
        'SMS',
        alertData
      );
      
      await this.sendBulkNotification(
        targetUsers.map(user => user.id),
        'PUSH',
        alertData
      );
    }
  }

  // Payment & Commission Notifications
  async sendPayoutProcessed(payoutId: string, partnerId: string, amount: number): Promise<void> {
    const partnerMembers = await this.getPartnerMembers(partnerId);
    
    await this.sendBulkNotification(
      partnerMembers.map(member => member.userId),
      'EMAIL',
      {
        title: 'Payment Processed 💰',
        message: `Your payout of ₹${amount.toLocaleString('en-IN')} has been processed and will reflect in your account shortly.`,
        type: 'SUCCESS',
        data: { payoutId, amount, type: 'payout_processed' }
      }
    );
  }

  async sendCommissionEarned(commissionId: string, salesPersonId: string, amount: number): Promise<void> {
    const salesPerson = await storage.getSalesPerson(salesPersonId);
    if (!salesPerson) return;

    // Notification would go to the sales person's linked user account
    // For now, we'll log it
    console.log(`Commission notification: Sales person ${salesPersonId} earned ₹${amount}`);
  }

  // Helper methods
  private async getUsersByRole(
    roles: string[], 
    filters: {
      oemId?: string;
      dealershipId?: string;
      showroomId?: string;
    }
  ): Promise<User[]> {
    try {
      const allUsers = await storage.getUsers();
      
      return allUsers.filter(user => {
        // Check if user has one of the required roles
        if (!roles.includes(user.role)) {
          return false;
        }
        
        // Apply filters
        if (filters.oemId && user.oemId !== filters.oemId) {
          return false;
        }
        if (filters.dealershipId && user.dealershipId !== filters.dealershipId) {
          return false;
        }
        if (filters.showroomId && user.showroomId !== filters.showroomId) {
          return false;
        }
        
        return true;
      });
    } catch (error) {
      console.error('Error fetching users by role:', error);
      return [];
    }
  }

  private async getPartnerMembers(partnerId: string): Promise<{ userId: string }[]> {
    try {
      const allUsers = await storage.getUsers();
      const partnerUsers = allUsers.filter(user => 
        user.partnerId === partnerId && 
        (user.role === 'PARTNER_ADMIN' || user.role === 'PARTNER_STAFF')
      );
      
      return partnerUsers.map(user => ({ userId: user.id }));
    } catch (error) {
      console.error('Error fetching partner members:', error);
      return [];
    }
  }

  async notifyStakeholders(eventType: string, workOrder: WorkOrder): Promise<void> {
    // Notification engine owns stakeholder messages now (NOTIFY_ENGINE=legacy restores this path).
    if (notifyEngine.isEnabled()) { notifyEngine.signal('work_order', workOrder.id); return; }
    // Send email notifications to relevant stakeholders based on event type
    try {
      // Fetch vehicle model and service names first
      const [vehicleModel, service] = await Promise.all([
        storage.getVehicleModel(workOrder.vehicleModelId),
        storage.getService(workOrder.serviceId)
      ]);

      const vehicleName = vehicleModel?.modelName || 'Vehicle';
      const serviceName = service?.name || 'Service';

      let stakeholders: User[] = [];
      let payload: NotificationPayload | null = null;

      switch (eventType) {
        case 'work_order_created':
          // Notify OEM Admin, Dealership Admin, and Showroom Manager
          stakeholders = await this.getUsersByRole(
            ['OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER'],
            {
              oemId: workOrder.oemId,
              dealershipId: workOrder.dealershipId,
              showroomId: workOrder.showroomId
            }
          );
          payload = {
            title: 'New Work Order Created',
            message: `Work Order #${workOrder.id.slice(0, 8)} has been created for ${vehicleName}. Customer: ${workOrder.customerName}. Service: ${serviceName}.`,
            type: 'INFO',
            data: { workOrderId: workOrder.id, type: 'work_order_created' }
          };
          break;

        case 'work_order_completed':
          // Notify all admins and managers
          stakeholders = await this.getUsersByRole(
            ['OEM_ADMIN', 'DEALERSHIP_ADMIN', 'SHOWROOM_MANAGER'],
            {
              oemId: workOrder.oemId,
              dealershipId: workOrder.dealershipId,
              showroomId: workOrder.showroomId
            }
          );
          payload = {
            title: 'Work Order Completed',
            message: `Work Order #${workOrder.id.slice(0, 8)} for ${vehicleName} has been completed.`,
            type: 'SUCCESS',
            data: { workOrderId: workOrder.id, type: 'work_order_completed' }
          };
          break;

        case 'work_order_assigned':
          // Notify showroom manager and sales person
          stakeholders = await this.getUsersByRole(
            ['SHOWROOM_MANAGER', 'SALES_PERSON'],
            {
              oemId: workOrder.oemId,
              showroomId: workOrder.showroomId
            }
          );
          // Add sales person if assigned
          if (workOrder.salesPersonId) {
            const salesPerson = await storage.getUser(workOrder.salesPersonId);
            if (salesPerson && !stakeholders.find(s => s.id === salesPerson.id)) {
              stakeholders.push(salesPerson);
            }
          }
          payload = {
            title: 'Work Order Assigned to Partner',
            message: `Work Order #${workOrder.id.slice(0, 8)} has been assigned to a partner for installation.`,
            type: 'INFO',
            data: { workOrderId: workOrder.id, type: 'work_order_assigned' }
          };
          break;
      }

      // Send email notifications to all stakeholders
      if (payload && stakeholders.length > 0) {
        // Extract product brand from service for dynamic from email
        let productBrand: string | undefined;
        try {
          const service = await storage.getService(workOrder.serviceId);
          productBrand = service?.productBrand || undefined;
        } catch (error) {
          console.error('Failed to fetch service for product brand:', error);
        }
        
        await this.sendBulkNotification(
          stakeholders.map(s => s.id),
          'EMAIL',
          payload,
          productBrand // Pass product brand for dynamic from email
        );
        console.log(`📧 Sent ${eventType} email notifications to ${stakeholders.length} stakeholders (from: ${productBrand || 'default'})`);
      }
    } catch (error) {
      console.error(`Failed to notify stakeholders for ${eventType}:`, error);
    }

    // Send webhooks to external systems
    try {
      await this.sendWebhookNotification(eventType, {
        workOrderId: workOrder.id,
        status: workOrder.status,
        oemId: workOrder.oemId,
        dealershipId: workOrder.dealershipId,
        showroomId: workOrder.showroomId
      });
    } catch (error) {
      console.error(`Failed to send webhook for ${eventType}:`, error);
    }
  }

  private async sendWebhookNotification(event: string, data: any): Promise<void> {
    // Implementation would fetch webhook subscriptions and send HTTP requests
    // This is a placeholder for webhook functionality
    console.log(`Webhook notification sent for event: ${event}`, data);
  }

  // Queue management for batch processing
  async processNotificationQueue(): Promise<void> {
    // This would be called by a background job
    try {
      const pendingNotifications = await storage.getPendingNotifications();
      
      for (const notification of pendingNotifications) {
        try {
          await this.processQueuedNotification(notification);
          
          await storage.updateNotification(notification.id, {
            status: 'SENT',
            sentAt: new Date()
          });
        } catch (error) {
          console.error(`Failed to process notification ${notification.id}:`, error);
          
          await storage.updateNotification(notification.id, {
            status: 'FAILED'
          });
        }
      }
    } catch (error) {
      console.error('Failed to process notification queue:', error);
    }
  }

  private async processQueuedNotification(notification: any): Promise<void> {
    const payload = typeof notification.payloadJson === 'string' 
      ? JSON.parse(notification.payloadJson)
      : notification.payloadJson;

    await this.processNotificationByChannel(
      notification.channel as 'EMAIL' | 'SMS' | 'PUSH',
      notification.actorId,
      payload
    );
  }

  // Template-based notifications
  async sendTemplatedNotification(
    userId: string,
    templateId: string,
    variables: Record<string, any>,
    channels: NotificationChannel = { push: true }
  ): Promise<void> {
    // This would load notification templates and replace variables
    // Implementation would depend on your templating system
    console.log(`Templated notification sent to ${userId} using template ${templateId}`);
  }
}

export const notificationService = new NotificationService();
