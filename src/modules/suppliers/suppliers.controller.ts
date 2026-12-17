import { Controller, Get, Post, Put, Delete, Body, Param, Query } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { SuppliersService } from './suppliers.service';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { PaginationSchema } from '../../common/dto/pagination.dto';
import {
  CreateSupplierSchema,
  UpdateSupplierSchema,
  CreatePurchaseOrderSchema,
  ReceiveGoodsSchema,
  PayPurchaseOrderSchema,
  ApprovePurchaseOrderSchema,
  UpdatePurchaseOrderItemsSchema,
} from './dto/suppliers.dto';
import type {
  CreateSupplierDto,
  UpdateSupplierDto,
  CreatePurchaseOrderDto,
  ReceiveGoodsDto,
  PayPurchaseOrderDto,
  ApprovePurchaseOrderDto,
  UpdatePurchaseOrderItemsDto,
} from './dto/suppliers.dto';

import { CROSS_BRANCH_ROLES, isCrossBranchRole } from '../../common/utils/branch-scope';

@ApiTags('suppliers')
@ApiBearerAuth()
@Controller('suppliers')
export class SuppliersController {
  constructor(private readonly suppliersService: SuppliersService) {}

  private resolvePoStoreScope(user: JwtPayload, storeId?: string): string | undefined {
    if (storeId === 'all') return undefined;
    if (storeId && storeId !== 'current') return storeId;
    if (user?.role && CROSS_BRANCH_ROLES.has(user.role.toLowerCase())) {
      return undefined;
    }
    return user.storeId;
  }

  @Get()
  @ApiOperation({ summary: 'List suppliers' })
  list(@Query(new ZodValidationPipe(PaginationSchema)) query: any) {
    return this.suppliersService.list(query);
  }

  // ── Static routes & purchase-order subroutes must be declared BEFORE :id routes ──
  @Get('invoices/check')
  @ApiOperation({ summary: 'Check if an invoice number already exists (pre-submission duplicate check)' })
  checkInvoiceNumber(
    @Query('invoiceNumber') invoiceNumber: string,
    @Query('supplierId') supplierId?: string,
  ) {
    return this.suppliersService.checkInvoiceNumber(invoiceNumber, supplierId);
  }

  @Get('purchase-orders/store')
  @ApiOperation({ summary: 'List POs for current store or all stores' })
  listPOs(
    @CurrentUser() user: JwtPayload,
    @Query(new ZodValidationPipe(PaginationSchema)) query: any,
    @Query('storeId') storeId?: string,
  ) {
    // Only cross-branch roles may widen the PO scope to other stores.
    const targetStoreId = !isCrossBranchRole(user.role)
      ? user.storeId
      : storeId === 'all'
        ? null
        : (storeId && storeId !== 'current' ? storeId : user.storeId);
    return this.suppliersService.listPurchaseOrders(targetStoreId, query);
  }

  @Get('purchase-orders/:id')
  @ApiOperation({ summary: 'Get purchase order detail (branch-scoped)' })
  getPO(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('storeId') storeId?: string,
  ) {
    return this.suppliersService.getPurchaseOrder(id, this.resolvePoStoreScope(user, storeId));
  }

  @Post('purchase-orders')
  @Roles('manager', 'owner', 'stock_officer')
  @ApiOperation({ summary: 'Create purchase order' })
  createPO(
    @Body(new ZodValidationPipe(CreatePurchaseOrderSchema)) dto: CreatePurchaseOrderDto,
    @CurrentUser() user: JwtPayload,
  ) {
    // Prefer explicit target branch from DTO if provided, falling back to authenticated user's effective store
    if (!dto.storeId && user.storeId) {
      dto.storeId = user.storeId;
    }
    return this.suppliersService.createPurchaseOrder(dto, user.sub);
  }

  @Post('purchase-orders/receive')
  @Roles('manager', 'owner', 'stock_officer')
  @ApiOperation({ summary: 'Receive goods against a PO — creates batches + updates stock' })
  receiveGoods(
    @Body(new ZodValidationPipe(ReceiveGoodsSchema)) dto: ReceiveGoodsDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.suppliersService.receiveGoods(
      dto,
      user.sub,
      (dto as any).storeId || this.resolvePoStoreScope(user),
    );
  }

  @Post('purchase-orders/:id/pay')
  @Roles('manager', 'owner')
  @ApiOperation({ summary: 'Record a payment against a purchase order' })
  payPurchaseOrder(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(PayPurchaseOrderSchema)) dto: PayPurchaseOrderDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.suppliersService.payPurchaseOrder(id, dto, user.sub, this.resolvePoStoreScope(user));
  }

  @Put('purchase-orders/:id/items')
  @Roles('manager', 'owner', 'supervisor')
  @ApiOperation({ summary: 'Update line items of a purchase order (Product name, quantity, unit cost)' })
  updatePurchaseOrderItems(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdatePurchaseOrderItemsSchema)) dto: UpdatePurchaseOrderItemsDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.suppliersService.updatePurchaseOrderItems(id, dto, user.sub, this.resolvePoStoreScope(user));
  }

  @Put('purchase-orders/:id/approve')
  @Roles('manager', 'owner', 'supervisor')
  @ApiOperation({ summary: 'Approve a purchase order' })
  approvePurchaseOrder(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(ApprovePurchaseOrderSchema)) dto: ApprovePurchaseOrderDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.suppliersService.approvePurchaseOrder(id, user.sub, this.resolvePoStoreScope(user), dto.notes, dto.items);
  }

  @Put('purchase-orders/:id/reject')
  @Roles('manager', 'owner', 'supervisor')
  @ApiOperation({ summary: 'Reject a purchase order' })
  rejectPurchaseOrder(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(ApprovePurchaseOrderSchema)) dto: ApprovePurchaseOrderDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.suppliersService.rejectPurchaseOrder(id, user.sub, this.resolvePoStoreScope(user), dto.notes);
  }

  @Delete('invoices/:id')
  @Roles('manager', 'owner', 'supervisor')
  @ApiOperation({ summary: 'Delete an uploaded invoice and its purchase order' })
  deleteInvoice(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.suppliersService.deleteInvoice(id, this.resolvePoStoreScope(user));
  }

  // ── Parameterized supplier :id subroutes ──
  @Get(':id/purchase-orders')
  @ApiOperation({ summary: 'List all POs for a specific supplier' })
  getSupplierPOs(
    @Param('id') id: string,
    @Query(new ZodValidationPipe(PaginationSchema)) query: any,
  ) {
    return this.suppliersService.getSupplierPOs(id, query);
  }

  @Get(':id/invoices')
  @ApiOperation({ summary: 'List all uploaded supplier invoices' })
  getSupplierInvoices(
    @Param('id') id: string,
    @Query(new ZodValidationPipe(PaginationSchema)) query: any,
  ) {
    return this.suppliersService.getSupplierInvoices(id, query);
  }

  @Get(':id/products')
  @ApiOperation({ summary: 'List all products ever sourced from a supplier' })
  getSupplierProducts(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.suppliersService.getSupplierProducts(id, user.storeId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get supplier by id' })
  getById(@Param('id') id: string) {
    return this.suppliersService.getById(id);
  }

  @Post()
  @Roles('manager', 'owner')
  @ApiOperation({ summary: 'Create supplier (manager/owner)' })
  create(@Body(new ZodValidationPipe(CreateSupplierSchema)) dto: CreateSupplierDto) {
    return this.suppliersService.create(dto);
  }

  @Put(':id')
  @Roles('manager', 'owner')
  @ApiOperation({ summary: 'Update supplier (manager/owner)' })
  update(@Param('id') id: string, @Body(new ZodValidationPipe(UpdateSupplierSchema)) dto: UpdateSupplierDto) {
    return this.suppliersService.update(id, dto);
  }

  @Delete(':id')
  @Roles('manager', 'owner')
  @ApiOperation({ summary: 'Delete / deactivate supplier' })
  delete(@Param('id') id: string) {
    return this.suppliersService.delete(id);
  }
}
