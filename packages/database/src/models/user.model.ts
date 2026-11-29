// =============================================================================
// User Mongoose Model
// =============================================================================

import mongoose, { Schema, Document, Model } from 'mongoose';

export interface IUserDocument extends Document {
  email: string;
  name: string;
  passwordHash: string;
  avatarUrl?: string;
  isActive: boolean;
  lastLoginAt?: Date;
  /** Monotonically increasing counter; incremented on password change / forced logout.
   *  Embedded in JWT as `gen`. Tokens with a stale gen are rejected. */
  tokenGeneration: number;
  createdAt: Date;
  updatedAt: Date;
}

const userSchema = new Schema<IUserDocument>(
  {
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 200,
    },
    passwordHash: {
      type: String,
      required: true,
      select: false, // Never return password hash by default
    },
    avatarUrl: {
      type: String,
      default: undefined,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    lastLoginAt: {
      type: Date,
      default: undefined,
    },
    tokenGeneration: {
      type: Number,
      default: 0,
      required: true,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc: any, ret: any) => {
        if (ret.passwordHash) delete ret.passwordHash;
        if (ret.__v !== undefined) delete ret.__v;
        return ret;
      },
    },
  }
);

// Index for case-insensitive email lookup
userSchema.index({ email: 1 }, { unique: true });

export const UserModel: Model<IUserDocument> =
  mongoose.models.User || mongoose.model<IUserDocument>('User', userSchema);
