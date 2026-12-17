import { Controller, Get, Post, Put, Patch, Body, Param, Query } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { ExpensesService } from './expenses.service';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { PaginationSchema } from '../../common/dto/pagination.dto';
import {
  CreateExpenseCategorySchema, CreateExpenseCategoryDto,
  CreateExpenseSchema, CreateExpenseDto,
  UpdateExpenseSchema, UpdateExpenseDto,
} from './dto/expenses.dto';
import { z } from 'zod';
import { isCrossBranchRole, resolveReadStoreScope } from '../../common/utils/branch-scope';

const ExpenseQuerySchema = PaginationSchema.extend({
  categoryId: z.string().uuid().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});

@ApiTags('expenses')
@ApiBearerAuth()
@Controller('expenses')
export class ExpensesController {
  constructor(private readonly expensesService: ExpensesService) {}

  @Get('categories')
  @ApiOperation({ summary: 'List expense categories for current store' })
  listCategories(@CurrentUser() user: JwtPayload) {
    return this.expensesService.listCategories(user.storeId);
  }

  @Post('categories')
  @Roles('manager', 'owner')
  @ApiOperation({ summary: 'Create custom expense category' })
  createCategory(
    @Body(new ZodValidationPipe(CreateExpenseCategorySchema)) dto: CreateExpenseCategoryDto,
    @CurrentUser() user: JwtPayload,
  ) {
    // Security: categories are created in the caller's store
    dto.storeId = user.storeId;
    return this.expensesService.createCategory(dto);
  }

  @Get('summary')
  @Roles('manager', 'supervisor', 'owner')
  @ApiOperation({ summary: 'Expense totals grouped by category' })
  getSummary(
    @CurrentUser() user: JwtPayload,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('storeId') storeId?: string,
  ) {
    return this.expensesService.getSummaryByCategory(resolveReadStoreScope(user, storeId), from, to);
  }

  @Get()
  @ApiOperation({ summary: 'List expenses with optional filters' })
  list(
    @CurrentUser() user: JwtPayload,
    @Query(new ZodValidationPipe(ExpenseQuerySchema)) query: any,
    @Query('storeId') storeId?: string,
  ) {
    // Only cross-branch roles may widen the scope; everyone else is pinned to
    // their own store no matter what they pass.
    const targetStoreId = !isCrossBranchRole(user.role)
      ? user.storeId
      : storeId === 'all'
        ? null
        : (storeId && storeId !== 'current' ? storeId : user.storeId);
    return this.expensesService.list(targetStoreId, query, user);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get one expense by id (branch-scoped)' })
  getById(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.expensesService.getById(id, user.storeId, user);
  }

  @Post()
  @ApiOperation({ summary: 'Record an expense' })
  create(
    @Body(new ZodValidationPipe(CreateExpenseSchema)) dto: CreateExpenseDto,
    @CurrentUser() user: JwtPayload,
  ) {
    // Security: expenses are recorded against the caller's store only
    dto.storeId = user.storeId;
    return this.expensesService.create(dto, user.sub);
  }

  @Put(':id')
  @Roles('manager', 'owner')
  @ApiOperation({ summary: 'Update an expense (manager/owner)' })
  update(
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateExpenseSchema)) dto: UpdateExpenseDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.expensesService.update(id, dto, user.storeId);
  }

  @Patch(':id/approve')
  @Roles('manager', 'owner')
  @ApiOperation({ summary: 'Approve expense (manager sign-off)' })
  approve(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.expensesService.approve(id, user.sub, user.storeId);
  }
}
