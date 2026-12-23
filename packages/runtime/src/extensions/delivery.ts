import { artifactDeliveryExtension, type ExtensionManifest } from '@quack/sdk';

export const manifest: ExtensionManifest = {
  name: 'delivery',
  description: 'Delivers sealed session artifacts and completion notifications',
  trust: 'public',
  session: () => [artifactDeliveryExtension()],
};
