import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Ip, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { StorefrontAuthService } from './storefront-auth.service';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { Public } from '../../common/decorators/public.decorator';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { CustomerAuthGuard } from './guards/customer-token.guard';
import {
  RegisterSchema, RegisterDto,
  LoginSchema, LoginDto,
  PinLoginSchema, PinLoginDto,
  SetPinSchema, SetPinDto,
  RefreshTokenSchema, RefreshTokenDto,
  UpdateProfileSchema, UpdateProfileDto,
  ChangePasswordSchema, ChangePasswordDto,
} from './dto/storefront-auth.dto';

@ApiTags('storefront-auth')
@Controller('storefront/auth')
export class StorefrontAuthController {
  constructor(private readonly authService: StorefrontAuthService) {}

  @Public()
  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a customer account' })
  register(@Body(new ZodValidationPipe(RegisterSchema)) dto: RegisterDto) {
    return this.authService.register(dto);
  }

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Email + password sign-in — staff credentials issue staff tokens, customers issue customer tokens',
  })
  login(
    @Body(new ZodValidationPipe(LoginSchema)) dto: LoginDto,
    @Ip() ip: string,
    @Headers('user-agent') userAgent?: string,
  ) {
    return this.authService.login(dto, { ip, userAgent });
  }

  @Public()
  @Post('pin-login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Email + PIN sign-in for staff and customers' })
  pinLogin(
    @Body(new ZodValidationPipe(PinLoginSchema)) dto: PinLoginDto,
    @Ip() ip: string,
    @Headers('user-agent') userAgent?: string,
  ) {
    return this.authService.pinLogin(dto, { ip, userAgent });
  }

  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Refresh customer access token' })
  refresh(@Body(new ZodValidationPipe(RefreshTokenSchema)) dto: RefreshTokenDto) {
    return this.authService.refresh(dto.refreshToken);
  }

  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke customer refresh token' })
  logout(@Body(new ZodValidationPipe(RefreshTokenSchema)) dto: RefreshTokenDto) {
    return this.authService.logout(dto.refreshToken);
  }

  @Public()
  @UseGuards(CustomerAuthGuard)
  @Get('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get the current customer (or signed-in staff) profile' })
  me(@CurrentUser() user: JwtPayload) {
    return this.authService.getProfile(user.sub, user.type);
  }

  @Public()
  @UseGuards(CustomerAuthGuard)
  @Put('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update the current customer profile' })
  updateMe(
    @CurrentUser() user: JwtPayload,
    @Body(new ZodValidationPipe(UpdateProfileSchema)) dto: UpdateProfileDto,
  ) {
    return this.authService.updateProfile(user.sub, dto, user.type);
  }

  @Public()
  @UseGuards(CustomerAuthGuard)
  @Put('me/pin')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create or change the signed-in customer’s sign-in PIN (password required)' })
  setPin(
    @CurrentUser() user: JwtPayload,
    @Body(new ZodValidationPipe(SetPinSchema)) dto: SetPinDto,
  ) {
    return this.authService.setPin(user.sub, dto);
  }

  @Public()
  @UseGuards(CustomerAuthGuard)
  @Put('me/password')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Change the current customer password' })
  changePassword(
    @CurrentUser() user: JwtPayload,
    @Body(new ZodValidationPipe(ChangePasswordSchema)) dto: ChangePasswordDto,
  ) {
    return this.authService.changePassword(user.sub, dto);
  }
}
