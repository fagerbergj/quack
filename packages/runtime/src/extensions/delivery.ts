import { artifactDeliveryExtension, type ExtensionManifest } from '@quack/sdk';

export const manifest: ExtensionManifest = { name: 'delivery', trust: 'public', session: () => [artifactDeliveryExtension()] };
