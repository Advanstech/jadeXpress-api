import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Resend } from 'resend';
import { render } from '@react-email/render';
import * as React from 'react';
import { WelcomeEmail } from './templates/welcome';
import { OtpEmail } from './templates/otp';
import { ReceiptEmail } from './templates/receipt';

@Injectable()
export class EmailService {
  private resend: Resend | null = null;
  private readonly logger = new Logger(EmailService.name);
  private isDevelopment = true;
  private readonly fromEmail: string;

  constructor(private config: ConfigService) {
    const apiKey = this.config.get<string>('RESEND_API_KEY');
    this.isDevelopment = this.config.get<string>('NODE_ENV') !== 'production';
    const from = this.config.get<string>('RESEND_FROM_EMAIL');
    this.fromEmail =
      (from && from.trim()) ||
      (this.isDevelopment ? 'onboarding@resend.dev' : 'noreply@jadexpress.com');

    if (apiKey) {
      this.resend = new Resend(apiKey);
    } else {
      this.logger.warn(
        'RESEND_API_KEY is not set. Emails will be logged to the console instead of sent.',
      );
    }
  }

  async sendWelcomeEmail(data: {
    to: string;
    firstName: string;
    temporaryPin: string;
    temporaryPassword?: string;
  }) {
    // For development, assuming frontend is running locally, we can construct the login URL
    const loginUrl = this.config.get<string>('FRONTEND_URL') || 'http://localhost:3000/login';

    const html = await render(
      React.createElement(WelcomeEmail, {
        firstName: data.firstName,
        email: data.to,
        temporaryPin: data.temporaryPin,
        temporaryPassword: data.temporaryPassword,
        loginUrl,
      })
    );

    return this.sendEmail({
      to: data.to,
      subject: 'Welcome to JadeXpress - Your Access Credentials',
      html,
    });
  }

  async sendOtpEmail(data: {
    to: string;
    firstName: string;
    otpCode: string;
    type: 'pin' | 'password';
  }) {
    const html = await render(
      React.createElement(OtpEmail, {
        firstName: data.firstName,
        otpCode: data.otpCode,
        type: data.type,
      })
    );

    return this.sendEmail({
      to: data.to,
      subject: `JadeXpress - Reset your ${data.type === 'pin' ? 'PIN' : 'Password'}`,
      html,
    });
  }

  async sendReceiptEmail(data: {
    to: string;
    customerName: string;
    receiptNumber: string;
    date: string;
    items: Array<{ name: string; quantity: number; unitPrice: string; totalPrice: string }>;
    subtotal: string;
    tax: string;
    total: string;
    tenderType: string;
  }) {
    const html = await render(
      React.createElement(ReceiptEmail, {
        customerName: data.customerName,
        receiptNumber: data.receiptNumber,
        date: data.date,
        items: data.items,
        subtotal: data.subtotal,
        tax: data.tax,
        total: data.total,
        tenderType: data.tenderType,
      })
    );

    return this.sendEmail({
      to: data.to,
      subject: `JadeXpress POS Receipt #${data.receiptNumber}`,
      html,
    });
  }

  /**
   * Sent when the bank has confirmed an online payment, and at placement for
   * cash-on-delivery orders (`payOnDelivery` — nothing is charged online, so
   * the order is confirmed immediately and the money is due to the courier).
   * Never sent for an unpaid online order, so the customer is never told an
   * unpaid order is confirmed.
   */
  async sendOrderConfirmation(data: {
    to: string;
    orderNumber: string;
    items: Array<{ name: string; quantity: number; pricePesewas: number }>;
    subtotalPesewas: number;
    shippingFeePesewas: number;
    totalPesewas: number;
    paidPesewas?: number;
    paymentMethod?: string;
    /** Cash on delivery: confirmed now, paid in cash to the courier on arrival. */
    payOnDelivery?: boolean;
    /** Absolute /track-order deep link (carries the order number + email). */
    trackUrl?: string;
    shippingAddress: { recipientName?: string; city?: string; region?: string; country?: string; street?: string };
  }) {
    const format = (p: number) => `₵${(p / 100).toFixed(2)}`;
    const itemsHtml = data.items
      .map((i) => `<tr><td>${i.name}</td><td>${i.quantity}</td><td>${format(i.pricePesewas)}</td></tr>`)
      .join('');
    const paid = data.paidPesewas ?? data.totalPesewas;
    const isCash = data.payOnDelivery === true;
    const methodLabel =
      data.paymentMethod === 'momo'
        ? 'Mobile Money'
        : data.paymentMethod === 'card'
          ? 'card'
          : data.paymentMethod === 'cash'
            ? 'cash on delivery'
            : (data.paymentMethod ?? 'your payment');
    const headline = isCash ? 'Order confirmed' : 'Payment received';
    const intro = isCash
      ? `Thank you for your order <strong>#${data.orderNumber}</strong> for ${format(data.totalPesewas)}. It is confirmed and we're preparing it for delivery. <strong>Please pay ${format(data.totalPesewas)} in cash to the courier when it arrives.</strong>`
      : `We've received your payment of <strong>${format(paid)}</strong> by ${methodLabel} for order <strong>#${data.orderNumber}</strong>. Your order is confirmed and we're preparing it for delivery.`;
    const totalLine = isCash
      ? `<p><strong>Total due on delivery: ${format(data.totalPesewas)}</strong></p>`
      : `<p><strong>Total paid: ${format(data.totalPesewas)}</strong></p>`;
    const html = `
      <h1>${headline}</h1>
      <p>Hi ${data.shippingAddress.recipientName ?? 'Customer'},</p>
      <p>${intro}</p>
      <h2>Order summary</h2>
      <table border="1" cellpadding="8" style="border-collapse:collapse;">
        <tr><th>Item</th><th>Qty</th><th>Price</th></tr>
        ${itemsHtml}
      </table>
      <p>Subtotal: ${format(data.subtotalPesewas)}</p>
      <p>Shipping: ${format(data.shippingFeePesewas)}</p>
      ${totalLine}
      <h2>Delivering to</h2>
      <p>${data.shippingAddress.recipientName ?? ''}<br/>${data.shippingAddress.street ?? ''}<br/>${data.shippingAddress.city ?? ''}, ${data.shippingAddress.region ?? ''}<br/>${data.shippingAddress.country ?? ''}</p>
      <p>Need to change the delivery details? Reply to this email with your order number.</p>
      ${data.trackUrl ? `<p style="margin-top:24px"><a href="${data.trackUrl}" style="background:#14432f;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block">Track your order</a></p><p style="color:#666;font-size:13px">Live status, courier and delivery updates: <a href="${data.trackUrl}">${data.trackUrl}</a></p>` : ''}
    `;
    return this.sendEmail({
      to: data.to,
      subject: isCash
        ? `JadeXpress — order #${data.orderNumber} confirmed (cash on delivery)`
        : `JadeXpress — payment received for order #${data.orderNumber}`,
      html,
    });
  }

  /**
   * Sent when staff move the parcel on — 'shipped' (handed to a courier) or
   * 'delivered' (courier service completed). The status change is already saved
   * before this runs, so a mail failure never blocks the admin.
   */
  async sendDeliveryUpdate(data: {
    to: string;
    customerName?: string;
    orderNumber: string;
    status: string;
    courier?: {
      provider?: string;
      service?: string;
      trackingNumber?: string;
      eta?: string;
    } | null;
    note?: string;
    /** Absolute /track-order deep link (carries the order number + email). */
    trackUrl?: string;
  }) {
    const delivered = data.status === 'delivered';
    const headline = delivered ? 'Your order has been delivered' : 'Your order is on the way';
    const courierLines = [
      data.courier?.provider
        ? `<p><strong>Courier:</strong> ${data.courier.provider}${data.courier.service ? ` · ${data.courier.service}` : ''}</p>`
        : '',
      data.courier?.trackingNumber
        ? `<p><strong>Tracking / waybill:</strong> ${data.courier.trackingNumber}</p>`
        : '',
      data.courier?.eta && !delivered ? `<p><strong>Expected:</strong> ${data.courier.eta}</p>` : '',
    ].join('');
    const html = `
      <h1>${headline}</h1>
      <p>Hi ${data.customerName ?? 'Customer'},</p>
      <p>${
        delivered
          ? `Order <strong>#${data.orderNumber}</strong> is complete and has been handed over. Thank you for shopping with JadeXpress.`
          : `Order <strong>#${data.orderNumber}</strong> has left our store and is on its way to you.`
      }</p>
      ${data.note ? `<blockquote style="border-left:3px solid #e8c46a;margin:16px 0;padding:8px 16px;color:#444">${data.note}</blockquote>` : ''}
      ${courierLines}
      ${data.trackUrl ? `<p style="margin-top:24px"><a href="${data.trackUrl}" style="background:#14432f;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block">Track your order</a></p><p style="color:#666;font-size:13px">Live status: <a href="${data.trackUrl}">${data.trackUrl}</a></p>` : ''}
    `;
    return this.sendEmail({
      to: data.to,
      subject: delivered
        ? `JadeXpress — order #${data.orderNumber} delivered`
        : `JadeXpress — order #${data.orderNumber} is on the way`,
      html,
    });
  }

  private async sendEmail(params: { to: string; subject: string; html: string }) {
    if (this.resend) {
      try {
        const result = await this.resend.emails.send({
          from: `JadeXpress <${this.fromEmail}>`, // MUST BE verified domain in Resend
          to: params.to,
          subject: params.subject,
          html: params.html,
        });
        
        if (result.error) {
          throw result.error;
        }
        
        this.logger.log(`Email sent to ${params.to}. Resend ID: ${result.data?.id}`);
        return result;
      } catch (error) {
        this.logger.error(`Failed to send email to ${params.to}`, error);
        // Fallback to console in development
        if (this.isDevelopment) {
          this.mockSend(params);
        }
      }
    } else {
      this.mockSend(params);
    }
  }

  private mockSend(params: { to: string; subject: string; html: string }) {
    this.logger.log('-------------------------------------------------------');
    this.logger.log(`📧 MOCK EMAIL SENT`);
    this.logger.log(`To:      ${params.to}`);
    this.logger.log(`Subject: ${params.subject}`);
    this.logger.log('-------------------------------------------------------');
    // If you want to see the HTML output, uncomment below
    // this.logger.debug(params.html);
  }
}
