import { Body, Controller, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtService } from '@nestjs/jwt';
import { FastifyRequest } from 'fastify';
import { OrdersService } from './orders.service';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CustomerAuthGuard } from './guards/customer-token.guard';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import {
  CreateOrderSchema, CreateOrderDto,
  UpdateOrderStatusSchema, UpdateOrderStatusDto,
  MarkPaidSchema, MarkPaidDto,
  PayLinkSchema, PayLinkDto,
} from './dto/order.dto';

@ApiTags('storefront-orders')
@Controller('storefront/orders')
export class OrdersController {
  constructor(
    private readonly ordersService: OrdersService,
    private readonly jwtService: JwtService,
  ) {}

  // ── Checkout — works for both guests and signed-in customers ────────────
  @Public()
  @Post()
  @ApiOperation({ summary: 'Place an order (guest or signed-in customer)' })
  async create(
    @Req() req: FastifyRequest,
    @Body(new ZodValidationPipe(CreateOrderSchema)) dto: CreateOrderDto,
  ) {
    await this.ordersService.validateStock(dto.items);
    const actor = await this.tryExtractActor(req.headers.authorization);
    return this.ordersService.createOrder(actor.customerId, dto, actor.staffId);
  }

  @Public()
  @Get('track')
  @ApiOperation({ summary: 'Guest order tracking by order number + email' })
  track(@Query('orderNumber') orderNumber: string, @Query('email') email: string) {
    return this.ordersService.trackOrder(orderNumber, email);
  }

  @Public()
  @UseGuards(CustomerAuthGuard)
  @Get('mine')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List the signed-in account\'s orders (customer or staff)' })
  listMine(@CurrentUser() user: JwtPayload) {
    return this.ordersService.listMine(user);
  }

  @Public()
  @UseGuards(CustomerAuthGuard)
  @Get('mine/:id')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get one of the signed-in account\'s orders by id or order number' })
  getMine(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.ordersService.getMine(id, user);
  }

  // ── Staff / admin ─────────────────────────────────────────────────────────
  // Every staff role may read the transaction ledger; the service scopes the
  // result — supervisors and above see every order, everyone else only the
  // orders they placed themselves. This mirrors POS sales history.
  @Get()
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List storefront transactions (role-scoped)' })
  listAll(@CurrentUser() user: JwtPayload, @Query('status') status?: string) {
    return this.ordersService.listAll(status, user);
  }

  @Get(':id')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get a storefront transaction by ID (role-scoped)' })
  getById(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.ordersService.getOrderById(id, user);
  }

  @Put(':id/status')
  @ApiBearerAuth()
  @Roles('supervisor', 'manager', 'owner')
  @ApiOperation({ summary: 'Update order fulfillment status (staff)' })
  updateStatus(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateOrderStatusSchema)) dto: UpdateOrderStatusDto,
  ) {
    return this.ordersService.updateStatus(id, dto);
  }

  @Post(':id/collect-cash')
  @ApiBearerAuth()
  @Roles('supervisor', 'manager', 'owner')
  @ApiOperation({ summary: 'Record cash collected on a cash-on-delivery order (staff)' })
  collectCash(@Param('id') id: string) {
    return this.ordersService.markCashCollected(id);
  }

  @Public()
  @Post(':id/pay-link')
  @ApiOperation({ summary: 'Create a hosted payment link for an unpaid order (N-Genius)' })
  createPayLink(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(PayLinkSchema)) dto: PayLinkDto,
  ) {
    return this.ordersService.createNgeniusPaymentLink(id, dto);
  }

  @Public()
  @Get(':id/payment-status')
  @ApiOperation({ summary: 'Poll a hosted payment (re-verifies with the gateway)' })
  paymentStatus(@Param('id') id: string) {
    return this.ordersService.getPaymentStatus(id);
  }

  @Public()
  @Put(':id/pay')
  @ApiOperation({ summary: 'Record payment against an order (public, for gateway callbacks)' })
  markPaid(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(MarkPaidSchema)) dto: MarkPaidDto,
  ) {
    return this.ordersService.markPaid(id, dto.reference, dto.gateway, dto.method);
  }

  // Best-effort verification of an optional bearer token on the public
  // checkout route so guest, signed-in customers and signed-in staff share one
  // endpoint. A customer token links the order to that customer; a staff token
  // attributes it to the staff member who placed it.
  private async tryExtractActor(
    authHeader?: string,
  ): Promise<{ customerId: string | null; staffId: string | null }> {
    if (!authHeader?.startsWith('Bearer ')) return { customerId: null, staffId: null };
    try {
      const payload = await this.jwtService.verifyAsync(authHeader.slice(7));
      if (payload?.type === 'customer') return { customerId: payload.sub ?? null, staffId: null };
      if (payload?.type === 'staff') return { customerId: null, staffId: payload.sub ?? null };
      return { customerId: null, staffId: null };
    } catch {
      return { customerId: null, staffId: null };
    }
  }
}
