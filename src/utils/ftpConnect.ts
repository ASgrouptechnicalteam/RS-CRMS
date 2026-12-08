import * as ftp from 'basic-ftp';
import { gate } from './gate';

// Hostinger allows 30 FTP logins at once for the whole server. Each kind of work
// gets its own small share (6 + 4 + 6, with room for ones still closing), so a page full of photos waits its turn
// and cannot block an upload or a bill.
export const ftpSlots = {
  listingReads: gate(6),
  listingWrites: gate(4),
  otherFiles: gate(6),
};

/** Logs in once a place is free. client.close() gives the place back. */
export async function connectFtp(
  slot: ReturnType<typeof gate>,
  timeoutMs?: number,
  signal?: AbortSignal,
) {
  const release = await slot(signal);
  const client = new ftp.Client(timeoutMs);
  const close = client.close.bind(client);
  client.close = () => {
    close();
    release();
  };
  try {
    client.ftp.verbose = false;
    await client.access({
      host: process.env.FTP_HOST,
      user: process.env.FTP_USERNAME,
      password: process.env.FTP_PASSWORD,
      port: parseInt(process.env.FTP_PORT || '21', 10),
      secure: false,
    });
  } catch (err) {
    client.close();
    throw err;
  }
  return client;
}

// Written as .htaccess into folders that sit inside the web root but must never be
// handed out by the web server (the API reads them over FTP and checks who is asking).
export const DENY_ALL = 'Require all denied\nDeny from all\nOptions -Indexes\n';
