// End-to-end encryption for everything sensitive (names, locations, zone, chat).
// The key lives only in the invite link's #fragment, which browsers never send
// to any server, so Firebase stores ciphertext it cannot read.

const te = new TextEncoder();
const td = new TextDecoder();

export function b64u(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Random 128-bit key, base64url (22 chars). */
export function newKeyString() {
  return b64u(crypto.getRandomValues(new Uint8Array(16)));
}

/** Random id from an unambiguous alphabet. 20 chars is about 100 bits. */
export function newRoomId(len = 20) {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let s = '';
  for (const b of bytes) s += abc[b % abc.length];
  return s;
}

export function importKey(keyString) {
  return crypto.subtle.importKey('raw', unb64u(keyString), 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ]);
}

/** Encrypt any JSON-able value into "iv.ciphertext". */
export async function seal(key, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    te.encode(JSON.stringify(value)),
  );
  return b64u(iv) + '.' + b64u(ct);
}

/** Decrypt a sealed string. Returns null if it is missing or tampered with. */
export async function unseal(key, sealed) {
  if (typeof sealed !== 'string' || !sealed.includes('.')) return null;
  try {
    const [iv, ct] = sealed.split('.');
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(iv) }, key, unb64u(ct));
    return JSON.parse(td.decode(pt));
  } catch {
    return null;
  }
}
