import { registerPlugin } from '@capacitor/core';

// The main app registers its own typed bridge (src/core/playback/nativePlayer.ts);
// this stub exists so package.json "main" resolves and cap sync / bundlers
// see a real entry.
export const TuboraNativePlayer = registerPlugin('TuboraNativePlayer');
