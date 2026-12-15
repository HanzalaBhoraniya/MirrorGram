import type { Command } from 'commander';
import { registerCatalogListChannelCommand } from './list-channel.ts';
import { registerCatalogPdfCommand } from './pdf.ts';

export function registerCatalogCommands(program: Command): void {
  const catalog = program
    .command('catalog')
    .description('Build visual PDF catalogs, photo books, and image list channels');

  registerCatalogPdfCommand(catalog);
  registerCatalogListChannelCommand(catalog);
}
