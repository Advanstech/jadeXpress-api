import {
  Controller, Get, Post, Put, Patch, Delete, Body, Param, Query, HttpCode, HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiBody, ApiQuery } from '@nestjs/swagger';
import { InventoryService } from './inventory.service';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { PaginationSchema } from '../../common/dto/pagination.dto';
import {
  CreateProductSchema, CreateProductDto,
  UpdateProductSchema, UpdateProductDto,
  StockAdjustmentSchema, StockAdjustmentDto,
  CreateBatchSchema, CreateBatchDto,
  CreateCategorySchema, CreateCategoryDto,
} from './dto/inventory.dto';
import { z } from 'zod';

const ProductQuerySchema = PaginationSchema.extend({
  type: z.string().optional(),
  categoryId: z.string().uuid().optional(),
  status: z.enum(['active', 'inactive', 'discontinued']).optional(),
  stock: z.enum(['in_stock', 'out_of_stock']).optional(),
  lowStock: z.coerce.boolean().optional(),
});

@ApiTags('inventory')
@ApiBearerAuth()
@Controller('inventory')
export class InventoryController {
  constructor(private readonly inventoryService: InventoryService) {}

  // ── Categories ────────────────────────────────────────────────────────────
  @Get('categories')
  @ApiOperation({ summary: 'List all active categories' })
  getCategories() {
    return this.inventoryService.getCategories();
  }

  @Post('categories')
  @Roles('manager', 'owner')
  @ApiOperation({ summary: 'Create product category' })
  createCategory(@Body(new ZodValidationPipe(CreateCategorySchema)) dto: CreateCategoryDto) {
    return this.inventoryService.createCategory(dto);
  }

  // ── Products ──────────────────────────────────────────────────────────────
  @Get('products')
  @ApiOperation({ summary: 'List products with optional search/filter' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'categoryId', required: false, type: String })
  @ApiQuery({ name: 'type', required: false, type: String })
  @ApiQuery({ name: 'lowStock', required: false, type: Boolean })
  getProducts(
    @CurrentUser() user: JwtPayload,
    @Query(new ZodValidationPipe(ProductQuerySchema)) query: any,
  ) {
    return this.inventoryService.getProducts(user.storeId, query);
  }

  @Post('products/search')
  @ApiOperation({ summary: 'Search products for invoice selection in the effective branch' })
  searchInvoiceProducts(@Body('query') query: string, @CurrentUser() user: JwtPayload) {
    return this.inventoryService.searchInvoiceProducts(user.storeId, typeof query === 'string' ? query : '');
  }

  @Get('products/barcode/:barcode')
  @ApiOperation({ summary: 'Barcode lookup — used by scanner at POS' })
  getByBarcode(@Param('barcode') barcode: string) {
    return this.inventoryService.getProductByBarcode(barcode);
  }

  @Get('products/:id')
  @ApiOperation({ summary: 'Get product by ID' })
  getProductById(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.inventoryService.getProductDetail(id, user.storeId);
  }

  @Post('products')
  @Roles('manager', 'owner', 'stock_officer')
  @ApiOperation({ summary: 'Create product' })
  createProduct(
    @CurrentUser() user: JwtPayload,
    @Body(new ZodValidationPipe(CreateProductSchema)) dto: CreateProductDto,
  ) {
    return this.inventoryService.createProduct(dto, user.storeId, user.sub);
  }

  @Put('products/:id')
  @Roles('manager', 'owner', 'stock_officer')
  @ApiOperation({ summary: 'Update product' })
  updateProduct(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Body(new ZodValidationPipe(UpdateProductSchema)) dto: UpdateProductDto,
  ) {
    return this.inventoryService.updateProduct(id, dto, user.sub, user.storeId);
  }

  @Delete('products/:id')
  @Roles('manager', 'owner', 'stock_officer')
  @ApiOperation({ summary: 'Delete product' })
  deleteProduct(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.inventoryService.deleteProduct(id, user.sub, user.storeId);
  }

  // ── Stock Items ────────────────────────────────────────────────────────────
  @Get('stock/:productId')
  @ApiOperation({ summary: 'Get stock level for product in current store' })
  getStockItem(@Param('productId') productId: string, @CurrentUser() user: JwtPayload) {
    return this.inventoryService.getStockItem(productId, user.storeId);
  }

  // ── Batches ────────────────────────────────────────────────────────────────
  // Static route must precede the parameterised one — otherwise "expiring"
  // is captured as :productId and fails UUID parsing.
  @Get('batches/expiring')
  @ApiOperation({ summary: 'Get expiring batches (default ≤90 days)' })
  getExpiringBatches(
    @CurrentUser() user: JwtPayload,
    @Query('days') days?: string,
  ) {
    return this.inventoryService.getExpiringBatches(user.storeId, days ? parseInt(days) : 90);
  }

  @Get('batches/:productId')
  @ApiOperation({ summary: 'Get all active batches for a product' })
  getBatches(@Param('productId') productId: string, @CurrentUser() user: JwtPayload) {
    return this.inventoryService.getBatches(productId, user.storeId);
  }

  @Post('batches')
  @Roles('manager', 'owner', 'stock_officer')
  @ApiOperation({ summary: 'Receive new stock batch' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        productId: { type: 'string' },
        storeId: { type: 'string' },
        supplierId: { type: 'string' },
        purchaseOrderId: { type: 'string' },
        batchNumber: { type: 'string' },
        quantityReceived: { type: 'number' },
        costPricePesewas: { type: 'number' },
        expiryDate: { type: 'string' },
        manufacturedDate: { type: 'string' },
      },
      required: ['productId', 'storeId', 'quantityReceived', 'costPricePesewas']
    }
  })
  createBatch(
    @Body(new ZodValidationPipe(CreateBatchSchema)) dto: CreateBatchDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.inventoryService.createBatch(dto, user.sub);
  }

  // ── Adjustments ────────────────────────────────────────────────────────────
  @Post('adjustments')
  @Roles('manager', 'owner', 'stock_officer')
  @ApiOperation({ summary: 'Manual stock adjustment with reason' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        productId: { type: 'string' },
        storeId: { type: 'string' },
        batchId: { type: 'string' },
        type: { type: 'string', enum: ['adjustment_in', 'adjustment_out', 'opening_stock'] },
        quantity: { type: 'number' },
        costPricePesewas: { type: 'number' },
        notes: { type: 'string' },
      },
      required: ['productId', 'storeId', 'type', 'quantity']
    }
  })
  adjust(
    @Body(new ZodValidationPipe(StockAdjustmentSchema)) dto: StockAdjustmentDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.inventoryService.adjust(dto, user.sub);
  }

  @Get('movements/:productId')
  @ApiOperation({ summary: 'Stock movement ledger for a product' })
  getMovements(
    @Param('productId') productId: string,
    @CurrentUser() user: JwtPayload,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.inventoryService.getMovements(productId, user.storeId, {
      from,
      to,
      page: page ? parseInt(page) : undefined,
      limit: limit ? parseInt(limit) : undefined,
    });
  }

  @Get('activities')
  @ApiOperation({ summary: 'All stock activity (movements incl. transfers/adjustments) with search, date filter, pagination' })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  getActivities(
    @CurrentUser() user: JwtPayload,
    @Query('search') search?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.inventoryService.getActivities(user.storeId, {
      search,
      from,
      to,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
  }

  @Get('reports/daily')
  @ApiOperation({ summary: 'Daily stock report per product (opening, in/out, sold, closing)' })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  getDailyReport(
    @CurrentUser() user: JwtPayload,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.inventoryService.getDailyStockReport(user.storeId, from, to);
  }

  // ── Alerts ─────────────────────────────────────────────────────────────────
  @Get('alerts')
  @ApiOperation({ summary: 'Active stock alerts (low stock, expiry)' })
  getAlerts(@CurrentUser() user: JwtPayload) {
    return this.inventoryService.getAlerts(user.storeId);
  }

  @Patch('alerts/:id/dismiss')
  @Roles('manager', 'owner', 'stock_officer')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Dismiss a stock alert' })
  dismissAlert(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.inventoryService.dismissAlert(id, user.sub);
  }
}
