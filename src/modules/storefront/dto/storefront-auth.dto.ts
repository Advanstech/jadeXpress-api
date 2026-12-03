import { z } from 'zod';

export const RegisterSchema = z.object({
  firstName: z.string().min(1).max(100),
  lastName: z.string().min(1).max(100),
  email: z.string().email(),
  phone: z.string().max(30).optional(),
  password: z.string().min(8).max(72),
});

export const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

/** 4 or 6 digits, matching the storefront's PIN keypad. */
const PinSchema = z
  .string()
  .regex(/^(\d{4}|\d{6})$/, 'PIN must be 4 or 6 digits');

export const PinLoginSchema = z.object({
  email: z.string().email(),
  pin: PinSchema,
});

export const SetPinSchema = z.object({
  pin: PinSchema,
  // A live session alone must not be enough to install a sign-in shortcut.
  currentPassword: z.string().min(1, 'Enter your account password'),
});

export const RefreshTokenSchema = z.object({
  refreshToken: z.string().min(1),
});

export const UpdateProfileSchema = z.object({
  firstName: z.string().min(1).max(100).optional(),
  lastName: z.string().min(1).max(100).optional().nullish().or(z.literal('')),
  phone: z.string().max(30).optional().nullish().or(z.literal('')),
  avatarUrl: z.string().url().optional().nullish().or(z.literal('')),
});

export const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8).max(72),
});

export type RegisterDto = z.infer<typeof RegisterSchema>;
export type LoginDto = z.infer<typeof LoginSchema>;
export type PinLoginDto = z.infer<typeof PinLoginSchema>;
export type SetPinDto = z.infer<typeof SetPinSchema>;
export type RefreshTokenDto = z.infer<typeof RefreshTokenSchema>;
export type UpdateProfileDto = z.infer<typeof UpdateProfileSchema>;
export type ChangePasswordDto = z.infer<typeof ChangePasswordSchema>;
