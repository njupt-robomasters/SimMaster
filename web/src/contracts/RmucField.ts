/** RMUC 2027 V1.1.0, metres in World Z-up Red-bottom-left coordinates ([0, 28] x [0, 15]).
 * The STEP court's two keyholes differ in width and bevel angle. Close each pair of open white
 * line ends along their outer edge. Both polygons are expressed directly in world metres.
 */
export const BASE_ZONE_BOUNDARIES = {
  red: [
    [5.39308, 8.47793], [5.05641, 8.71359], [3.57253, 8.71359],
    [2.20778, 9.50153], [0.77029, 8.67159], [0.77029, 6.28672],
    [2.20778, 5.45678], [3.57253, 6.24471], [5.05646, 6.24471], [5.39313, 6.48037],
  ],
  blue: [
    [22.57996, 6.61936], [22.87058, 6.32884], [24.35452, 6.32884],
    [25.79221, 5.49879], [27.22970, 6.32872], [27.22970, 8.71360],
    [25.79221, 9.54353], [24.35447, 8.71346], [22.87058, 8.71346], [22.57996, 8.42294],
  ],
} as const;

/** MJCF base pivots and outpost feet (groups 27/28), plus the STEP fortress crests (World Z-up metres). */
export const RMUC_7V7_STRUCTURES = {
  redBase: { x: 2.389, y: 7.5, z: 0 },
  blueBase: { x: 25.611, y: 7.5, z: 0 },
  redOutpost: { x: 10.899970067, y: 3.635851289, z: 0.350587856 },
  blueOutpost: { x: 17.100015519, y: 11.364461358, z: 0.350587856 },
  redFortress: { x: 6.57113, y: 7.50019 },
  blueFortress: { x: 21.42886, y: 7.50013 },
} as const;
