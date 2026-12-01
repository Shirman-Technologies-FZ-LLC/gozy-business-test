// ============================================================
// GOZY — MAIN DRIVER PANEL LOADER  (for the green routine/schedule card)
// File: apps/api/src/mainDriverPanel.ts   (NEW)
//
// Best-effort: returns the subscriber's MAIN driver (name, car, plate, face
// photo) so the confirmed green ROUTINE/SCHEDULE card can show the
// "YOUR MAIN DRIVER" panel — exactly like the on-demand confirmed card.
//
// NEVER throws: if the subscriber has no main_driver_id, or anything fails,
// it returns null and the card falls back to its note. Mirrors the fetch in
// confirmedCard.ts (drivers table + Supabase Storage photo).
// ============================================================

import { db } from '@gozy/db';
import { sql } from 'drizzle-orm';

const DRIVER_BUCKET = 'driver-photos';
const VEHICLE_BUCKET = 'vehicle-photos';

function firstRow(res: any): any | undefined {
  return res?.rows?.[0] ?? (Array.isArray(res) ? res[0] : undefined);
}

// Supabase Storage (private) -> data URI. Best-effort; never throws.
async function downloadDataUri(bucket: string, path?: string | null): Promise<string | undefined> {
  if (!path) return undefined;
  try {
    const baseUrl = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!baseUrl || !key) return undefined;
    const encPath = String(path).split('/').map(encodeURIComponent).join('/');
    const res = await fetch(`${baseUrl}/storage/v1/object/${bucket}/${encPath}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    });
    if (!res.ok) return undefined;
    const mime = res.headers.get('content-type') || 'image/jpeg';
    const buf = Buffer.from(await res.arrayBuffer());
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return undefined;
  }
}

export interface MainDriverPanel {
  driver: { name: string; carLine: string; plate: string };
  faceDataUri?: string;
  carDataUri?: string;
}

// The subscriber's main driver for the green card, or null if none is set /
// anything fails (the card then shows its fallback note — never a dead card).
export async function loadMainDriverPanel(subscriberId: string): Promise<MainDriverPanel | null> {
  try {
    const subRow = firstRow(await db.execute(
      sql`select main_driver_id from subscribers where id = ${subscriberId}::uuid limit 1`));
    const mainDriverId = subRow?.main_driver_id;
    if (!mainDriverId) return null;

    const drv = firstRow(await db.execute(
      sql`select name, vehicle_model, vehicle_color, vehicle_plate, photo_url, vehicle_photo_url
          from drivers where id = ${mainDriverId}::uuid limit 1`));
    if (!drv) return null;

    const carLine = [drv.vehicle_color, drv.vehicle_model].filter(Boolean).join(' ').trim();
    const [faceDataUri, carDataUri] = await Promise.all([
      downloadDataUri(DRIVER_BUCKET, drv.photo_url),
      downloadDataUri(VEHICLE_BUCKET, drv.vehicle_photo_url),
    ]);

    return {
      driver: {
        name: String(drv.name ?? 'Your driver'),
        carLine: carLine || String(drv.vehicle_model ?? ''),
        plate: String(drv.vehicle_plate ?? ''),
      },
      faceDataUri,
      carDataUri,
    };
  } catch (e: any) {
    console.warn('[mainDriverPanel] load failed (card shows fallback):', e?.message);
    return null;
  }
}
