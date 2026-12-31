export const SIMULATOR = "/system/simulator";
export const DRILLS = `${SIMULATOR}/drills`;
export const REPLAY = `${SIMULATOR}/intelligence`;

export const drillPath = (id: string) => `${DRILLS}/${encodeURIComponent(id)}`;
