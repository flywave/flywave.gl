/* Copyright (C) 2025 flywave.gl contributors */

/**
 * 真实股道数据（园区布局规划 v1 的铁路要素，WGS84 经纬度）：
 * 4 条 OSM 站场股道（实测）+ 2 条雨棚装卸线（影像描迹，规划）。
 *
 * 数据取自货场孪生工程的 `railway-track` story（同一份输入），用于在引擎仓库内
 * 复现同一内容、同一视角下的细线 AA 稳定性实验。坐标均为 [lng, lat]。
 */
export interface IRailTrackFeature {
    readonly type: "Feature";
    readonly geometry: {
        readonly type: "LineString";
        readonly coordinates: ReadonlyArray<readonly [number, number]>;
    };
    readonly properties: { readonly name: string; readonly gaugeM: number };
}

export const RAILWAY_TRACKS: ReadonlyArray<IRailTrackFeature> = [
    {
        type: "Feature",
        geometry: {
            type: "LineString",
            coordinates: [
                [112.6271315, 37.6882168],
                [112.6360849, 37.6931779]
            ]
        },
        properties: { name: "雨棚装卸线A（北）", gaugeM: 1.435 }
    },
    {
        type: "Feature",
        geometry: {
            type: "LineString",
            coordinates: [
                [112.6274711, 37.687833],
                [112.6364245, 37.6927941]
            ]
        },
        properties: { name: "雨棚装卸线B（南）", gaugeM: 1.435 }
    },
    {
        type: "Feature",
        geometry: {
            type: "LineString",
            coordinates: [
                [112.6268911, 37.6873387],
                [112.6268915, 37.6873389],
                [112.6369612, 37.6929209],
                [112.6373542, 37.6931094],
                [112.6375955, 37.6932085],
                [112.638301, 37.6933645],
                [112.6390856, 37.6934037],
                [112.6396703, 37.6933337],
                [112.6401987, 37.6932],
                [112.6407647, 37.6929654],
                [112.6409491, 37.6928751],
                [112.6414272, 37.6926375],
                [112.6415725, 37.6925677]
            ]
        },
        properties: { name: "站场股道", gaugeM: 1.435 }
    },
    {
        type: "Feature",
        geometry: {
            type: "LineString",
            coordinates: [
                [112.6407669, 37.6920319],
                [112.6406809, 37.6920273],
                [112.6405652, 37.6920126],
                [112.6402348, 37.6919774],
                [112.639677, 37.691848],
                [112.6391786, 37.6916444],
                [112.6387946, 37.6914755],
                [112.6384673, 37.6913279],
                [112.6286129, 37.6858613],
                [112.6283287, 37.6856716]
            ]
        },
        properties: { name: "站场股道", gaugeM: 1.435 }
    },
    {
        type: "Feature",
        geometry: {
            type: "LineString",
            coordinates: [
                [112.6283482, 37.6856479],
                [112.6283485, 37.685648],
                [112.6388159, 37.6914489],
                [112.6391786, 37.6916444]
            ]
        },
        properties: { name: "站场股道", gaugeM: 1.435 }
    },
    {
        type: "Feature",
        geometry: {
            type: "LineString",
            coordinates: [
                [112.6414272, 37.6926375],
                [112.6409302, 37.6928329],
                [112.6408173, 37.6928739],
                [112.6405493, 37.6929728],
                [112.6397111, 37.6931415],
                [112.63905, 37.693149],
                [112.6383982, 37.693063],
                [112.6377343, 37.6928519],
                [112.6376246, 37.6928038],
                [112.6372006, 37.6925749],
                [112.6271682, 37.6870178],
                [112.6271681, 37.6870177]
            ]
        },
        properties: { name: "站场股道", gaugeM: 1.435 }
    }
];
