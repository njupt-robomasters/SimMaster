/** RMUC 2027 V1.1.0, metres. The STEP court's two keyholes differ in width and bevel angle.
 * Close each pair of open white line ends along their outer edge. Both polygons are expressed
 * in the owning team's coordinates (+X toward its own base), as used by the RFID reader.
 */
export const BASE_ZONE_BOUNDARIES = {
  red: [
    [8.60692, -0.97793], [8.94359, -1.21359], [10.42747, -1.21359],
    [11.79222, -2.00153], [13.22971, -1.17159], [13.22971, 1.21328],
    [11.79222, 2.04322], [10.42747, 1.25529], [8.94354, 1.25529], [8.60687, 1.01963],
  ],
  blue: [
    [8.57996, -0.88064], [8.87058, -1.17116], [10.35452, -1.17116],
    [11.79221, -2.00121], [13.22970, -1.17128], [13.22970, 1.21360],
    [11.79221, 2.04353], [10.35447, 1.21346], [8.87058, 1.21346], [8.57996, 0.92294],
  ],
} as const;

/** MJCF base pivots and outpost feet (groups 27/28), plus the STEP fortress crests. */
export const RMUC_7V7_STRUCTURES = {
  redBase: { x: 11.611, y: 0, z: 0 },
  blueBase: { x: -11.611, y: 0, z: 0 },
  redOutpost: { x: 3.100029933, y: 3.864148711, z: 0.350587856 },
  blueOutpost: { x: -3.100015519, y: -3.864461358, z: 0.350587856 },
  redFortress: { x: 7.42887, y: -0.00019 },
  blueFortress: { x: -7.42886, y: -0.00013 },
} as const;
