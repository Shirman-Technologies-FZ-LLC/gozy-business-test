// ============================================================
// GOZY - TABLES THE DRIVER APP USES
// File: apps/api/src/push/tables.ts
//
// These tables already exist in the database (built 1-2 Sep for the driver
// app). They were never described to Drizzle, so this file does it - here,
// not in packages/db/src/schema.ts, so nothing existing is touched.
// ============================================================

import { pgTable, uuid, text, timestamp, primaryKey } from 'drizzle-orm/pg-core';

// One row per phone. A driver may have more than one.
export const driver_devices = pgTable('driver_devices', {
  driver_id:  uuid('driver_id').notNull(),
  token:      text('token').notNull(),
  platform:   text('platform').notNull(),      // 'ios' | 'android'
  updated_at: timestamp('updated_at', { withTimezone: true }),
}, (t) => ({
  pk: primaryKey({ columns: [t.driver_id, t.token] }),
}));

// The switches. Same table my_trips and the driver functions read.
export const app_config = pgTable('app_config', {
  key:   text('key').primaryKey(),
  value: text('value'),
});

export type DriverDevice = typeof driver_devices.$inferSelect;
