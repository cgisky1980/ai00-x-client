export const seasons = ['spring', 'summer', 'autumn', 'winter'] as const;
export type Season = typeof seasons[number];

// Landscape pigments shared by the lawn, its exposed soil and the floating turf.
export const meadow = {
    spring: {
        blades: ['#81c784', '#a5d6a7', '#c8e6c9'], shade: '#5d7c3d', turf: '#81c784',
        earth: '#6d4c41', deep: '#3e2723', mineral: '#8d6e63', flowers: ['#f18cab', '#fff0f5', '#ac89cb', '#efd36a'],
    },
    summer: {
        blades: ['#5d7c3d', '#7cb342', '#a5d6a7'], shade: '#166534', turf: '#5d7c3d',
        earth: '#5d4037', deep: '#3e2723', mineral: '#8d6e63', flowers: ['#fde047', '#fff8e6', '#e97865', '#829bdb'],
    },
    autumn: {
        blades: ['#b8860b', '#c9956c', '#d4a574'], shade: '#8b6914', turf: '#c9956c',
        earth: '#6d4c41', deep: '#4e342e', mineral: '#c9956c', flowers: ['#daa520', '#dd8751', '#bc706a', '#efcb8f'],
    },
    winter: {
        blades: ['#b0bec5', '#cfd8dc', '#f0f0f0'], shade: '#b0bec5', turf: '#f0f0f0',
        earth: '#5d4037', deep: '#4e342e', mineral: '#b0bec5', flowers: ['#ffffff', '#dfd2ec', '#f4e9dc'],
    },
};

export function meadowRandom(seed: number) {
    return () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 4294967296;
    };
}
