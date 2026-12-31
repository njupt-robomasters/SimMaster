/** 2027 module coordinates follow the detection plane, in metres (Fig. 3-16). */
export const ARMOR_HIT_AREA = { widthM: 0.111, heightM: 0.096, chamferM: 0.005 } as const;
export const ARMOR_SHELL = { widthM: 0.141, heightM: 0.125 } as const;

export interface RobotArmorMountJson {
  id: number;
  side?: string;
  parentLink: string;
  localPosMj: [number, number, number];
  outwardNormalMj: [number, number, number];
}
