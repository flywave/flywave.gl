/* Copyright (C) 2025 flywave.gl contributors */

import { expect } from "chai";

import { cloudShadowWindowFar } from "../../src/clouds/cloudShadowWindow";

/**
 * The cascade window must reach the ground the camera looks at, whatever the
 * altitude. The fixed 100 km default only covers ground near the camera: from
 * the air the visible ground lies entirely beyond it and the sun-sheared
 * cascade boxes then touch it patchily, rendering the shadows as scattered
 * dark patches detached from the clouds. The estimate widens with the view
 * diagonal and the cloud-shell shear, stays at the default for street-level
 * views (their verified-correct layout must not move) and is capped so the
 * far ground keeps no shadow rather than one smeared by kilometre-scale
 * texels.
 */

const DEFAULT_FAR = 100000;
const MAX_FAR = 500000;

/** The 167 km near-nadir pose the patchy coverage was first seen on. */
function nadirPose() {
    return {
        centreRayHitMetres: 167110,
        // fov 40° vertical, aspect 1.137 (1406×1237): half the diagonal fov.
        halfDiagonalFovRadians: Math.atan(Math.tan((40 * Math.PI) / 360) * Math.sqrt(1 + 1.137 * 1.137)),
        cloudTopMetres: 2200,
        cloudThicknessMetres: 2000,
        // Sun ~27° above the horizon.
        sunTanElevation: 0.51,
        defaultFarMetres: DEFAULT_FAR,
        maxFarMetres: MAX_FAR
    };
}

describe("cloud shadow window far", () => {
    it("street-level views keep the default window unchanged", () => {
        const far = cloudShadowWindowFar({
            centreRayHitMetres: 3000,
            halfDiagonalFovRadians: 0.5,
            cloudTopMetres: 2200,
            cloudThicknessMetres: 2000,
            sunTanElevation: 0.51,
            defaultFarMetres: DEFAULT_FAR,
            maxFarMetres: MAX_FAR
        });
        expect(far).to.equal(DEFAULT_FAR);
    });

    it("reaches the ground an aerial view looks at, past the default", () => {
        const far = cloudShadowWindowFar(nadirPose());
        // The view diagonal puts the frame edge ~191 km out; the shear adds
        // ~8 km. Both must be inside the window for full coverage.
        expect(far).to.be.greaterThan(DEFAULT_FAR);
        expect(far).to.be.greaterThan(191000 + 8000);
        expect(far).to.equal(167110 / Math.cos(nadirPose().halfDiagonalFovRadians) + 4200 / 0.51);
    });

    it("caps the window so the far ground keeps no shadow rather than mush", () => {
        expect(
            cloudShadowWindowFar({ ...nadirPose(), centreRayHitMetres: Infinity })
        ).to.equal(MAX_FAR);
        expect(
            cloudShadowWindowFar({ ...nadirPose(), centreRayHitMetres: 3e6 })
        ).to.equal(MAX_FAR);
    });

    it("widens the shear margin as the sun drops towards the horizon", () => {
        const high = cloudShadowWindowFar(nadirPose());
        const low = cloudShadowWindowFar({ ...nadirPose(), sunTanElevation: 0.15 });
        expect(low).to.be.greaterThan(high);
        // The margin grows by thickness/tan: 4200/0.15 - 4200/0.51 ≈ 19.8 km.
        expect(low - high).to.be.greaterThan(15000);
    });

    it("covers the cloud thickness in the shear margin", () => {
        const withThickness = cloudShadowWindowFar(nadirPose());
        const without = cloudShadowWindowFar({ ...nadirPose(), cloudThicknessMetres: 0 });
        // Large values cancel: compare with a tolerance, not exactly.
        expect(withThickness - without).to.be.closeTo(2000 / 0.51, 1e-6);
    });
});
