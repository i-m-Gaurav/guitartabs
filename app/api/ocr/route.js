// TabVault photo OCR — https://<your-site>/api/ocr
//   POST { image: "data:image/jpeg;base64,..." }  -> { title, artist, notes: [{ string, note, section }], model }

import { NextResponse } from 'next/server';
import { isAuthorized, parseJson, describeError } from '../../../lib/songs';
import { readTabPhoto } from '../../../lib/ocr';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120; // free vision models can be slow

const NO_STORE = { 'Cache-Control': 'no-store' };

export async function POST(request) {
  try {
    if (!isAuthorized(request.headers.get('x-tabvault-key'))) {
      return NextResponse.json({ error: 'Password required' }, { status: 401, headers: NO_STORE });
    }
    const result = await readTabPhoto(parseJson(await request.text()));
    return NextResponse.json(result, { headers: NO_STORE });
  } catch (err) {
    const { status, message } = describeError(err);
    if (status >= 500) console.error('[tabvault ocr]', err);
    return NextResponse.json({ error: message }, { status, headers: NO_STORE });
  }
}
