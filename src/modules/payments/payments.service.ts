import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InitializePaystackDto } from './dto/initialize-paystack.dto';

/**
 * Legacy gateway helpers.
 *
 * NOTE: There is no direct "Stanbic/Advansis REST" integration. Stanbic Bank
 * Ghana collections are processed through N-Genius (`ngenius.service.ts`),
 * which is the only rail with live credentials. The former
 * initializeStanbic/verifyStanbic/requestMomo stubs were removed on purpose:
 * they returned fabricated PENDING_* payloads and could never confirm a
 * payment, so anything that called them silently stalled.
 */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private readonly paystackBaseUrl = 'https://api.paystack.co';

  constructor(private readonly config: ConfigService) {}

  async initializePaystack(dto: InitializePaystackDto) {
    const secretKey = this.config.get<string>('payments.paystackSecretKey');
    if (!secretKey) {
      throw new InternalServerErrorException('Paystack secret key is missing');
    }

    try {
      const res = await fetch(`${this.paystackBaseUrl}/transaction/initialize`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: dto.email,
          amount: dto.amount,
          currency: dto.currency,
          metadata: dto.metadata,
          callback_url:
            dto.callbackUrl ??
            this.config.get<string>('payments.paystackCallbackUrl'),
        }),
      });

      const json = await res.json();
      if (!res.ok || !json.status) {
        this.logger.error(json);
        throw new BadRequestException(json.message ?? 'Paystack init failed');
      }

      return {
        authorization_url: json.data.authorization_url,
        reference: json.data.reference,
      };
    } catch (err: any) {
      this.logger.error(err);
      throw new BadRequestException(
        err?.message ?? 'Unable to initialize Paystack payment',
      );
    }
  }

  async verifyPaystack(reference: string) {
    const secretKey = this.config.get<string>('payments.paystackSecretKey');
    if (!secretKey) {
      throw new InternalServerErrorException('Paystack secret key is missing');
    }

    try {
      const res = await fetch(
        `${this.paystackBaseUrl}/transaction/verify/${reference}`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${secretKey}`,
            'Content-Type': 'application/json',
          },
        },
      );

      const json = await res.json();
      if (!res.ok || !json.status) {
        throw new BadRequestException(json.message ?? 'Paystack verify failed');
      }

      return {
        status: json.data.status,
        reference: json.data.reference,
        amount: json.data.amount,
        currency: json.data.currency,
        paidAt: json.data.paid_at,
        channel: json.data.channel,
        metadata: json.data.metadata,
      };
    } catch (err: any) {
      this.logger.error(err);
      throw new BadRequestException(
        err?.message ?? 'Unable to verify Paystack payment',
      );
    }
  }

  /**
   * HMAC-SHA256 webhook verification.
   *
   * `rawBody` must be the exact bytes the bank signed — never
   * JSON.stringify(payload), whose key order and spacing differ from the
   * sender's serialisation. main.ts enables `rawBody: true` for this reason.
   */
  verifyHmacSignature(
    rawBody: string | Buffer | undefined,
    signature: string | undefined,
    secret: string | undefined,
  ): boolean {
    if (!rawBody || !signature || !secret) return false;

    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const crypto = require('crypto');
      const expected = crypto
        .createHmac('sha256', secret)
        .update(rawBody)
        .digest('hex');
      const provided = signature.trim().toLowerCase().replace(/^sha256=/, '');
      // timingSafeEqual throws when lengths differ — compare lengths first.
      if (provided.length !== expected.length) return false;
      return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
    } catch {
      return false;
    }
  }
}
