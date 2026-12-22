import type { Metadata, Viewport } from 'next';
import { DM_Sans, Instrument_Serif, Geist_Mono } from 'next/font/google';
import './globals.css';

const display = Instrument_Serif({ variable: '--instrument', weight: '400', subsets: ['latin'] });
const body = DM_Sans({ variable: '--dm', subsets: ['latin'] });
const mono = Geist_Mono({ variable: '--font-geist-mono', subsets: ['latin'] });

export const metadata: Metadata = {
  title: 'Heirloom',
  description: 'A dead-man’s-switch inheritance vault on Solana devnet, with Claude as the check-in companion.',
};

export const viewport: Viewport = { width: 'device-width', initialScale: 1 };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${display.variable} ${body.variable} ${mono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
