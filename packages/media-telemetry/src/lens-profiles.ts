export interface LensPreset {
  camera: string;
  width: number;
  height: number;
  fx: number;
  fy: number;
  cx: number;
  cy: number;
  k: [number, number, number, number];
  frameReadoutTime?: number;
}

// Auto-extracted from gyroflow/lens_profiles (93 profiles)
// Source: https://github.com/gyroflow/lens_profiles — Wide mode, OpenCV fisheye model
const builtinPresets: LensPreset[] = [
  // DJI
  { camera: "Action 3", width: 2688, height: 1512, fx: 1087.01, fy: 1086.34, cx: 1345.66, cy: 758.46, k: [0.326693, 0.281055, -0.444648, 0.556369] },
  { camera: "Action 3", width: 3840, height: 2160, fx: 1400.77, fy: 1401.01, cx: 1926.79, cy: 1086.72, k: [0.286197, -0.082654, 0.074304, -0.058686] },
  { camera: "Action 3", width: 4096, height: 3072, fx: 1481.74, fy: 1481.21, cx: 2056.03, cy: 1546.83, k: [0.303207, -0.089648, 0.052517, -0.029652] },
  // Action 4 — 从 DJI 视频嵌入的 clip_meta 真实标定值（digital_focal_length + distortion_coefficients）
  { camera: "Osmo Action 4", width: 3840, height: 2880, fx: 1457.07, fy: 1457.07, cx: 1920.0, cy: 1440.0, k: [0.15513, 0.13714, -0.09386, 0.00417] },
  { camera: "Osmo Action 4", width: 3840, height: 2160, fx: 1400.77, fy: 1401.01, cx: 1926.79, cy: 1086.72, k: [0.286197, -0.082654, 0.074304, -0.058686] },
  { camera: "Osmo Action 4", width: 2688, height: 1512, fx: 1087.01, fy: 1086.34, cx: 1345.66, cy: 758.46, k: [0.326693, 0.281055, -0.444648, 0.556369] },
  { camera: "Osmo Action", width: 1920, height: 1080, fx: 865.01, fy: 864.61, cx: 986.82, cy: 555.48, k: [0.230872, 0.377721, -0.223348, 0.198895] },
  { camera: "Osmo Action", width: 2720, height: 2040, fx: 1158.25, fy: 1159.03, cx: 1369.58, cy: 995.03, k: [0.200844, 0.050299, -0.127454, 0.035722] },
  { camera: "Osmo Action", width: 2720, height: 1530, fx: 1568.71, fy: 1568.44, cx: 1377.11, cy: 762.84, k: [0.207942, 0.024117, -0.074042, -0.007886] },
  { camera: "Osmo Action", width: 3840, height: 2160, fx: 2605.1, fy: 2603.98, cx: 1829.59, cy: 1103.25, k: [0.140101, 0.106029, -0.381721, 0.225007] },
  { camera: "Osmo Action", width: 4000, height: 3000, fx: 1722.46, fy: 1722.15, cx: 1998.04, cy: 1480.09, k: [0.200308, 0.049021, -0.124495, 0.033582] },
  { camera: "Osmo Action 1", width: 3840, height: 2160, fx: 1721.69, fy: 1721.6, cx: 1917.19, cy: 1060.13, k: [0.196048, 0.048288, -0.132412, 0.042012] },
  { camera: "Osmo Action 1", width: 4000, height: 3000, fx: 1621.94, fy: 1623.28, cx: 2027.84, cy: 1520.41, k: [0.216521, 0.064033, -0.13193, 0.039278] },
  { camera: "Osmo Action 3", width: 2688, height: 2016, fx: 1089.9, fy: 1087.93, cx: 1346.16, cy: 1010.23, k: [0.29665, -0.154997, 0.232698, -0.170002] },
  { camera: "Osmo Action 3", width: 3840, height: 2160, fx: 1402.51, fy: 1402.73, cx: 1930.51, cy: 1082.72, k: [0.280253, -0.05569, 0.004368, -0.009104] },
  { camera: "Osmo Action 3", width: 4096, height: 3072, fx: 1445.99, fy: 1445.58, cx: 2053.71, cy: 1530.1, k: [0.451019, -0.220026, 0.259231, -0.122028] },
  { camera: "Osmo Pocket", width: 1920, height: 1080, fx: 3997.9, fy: 2812.37, cx: 789.12, cy: 719.93, k: [0.52797, 3.566788, -87.932342, 772.185839] },
  { camera: "Osmo Pocket", width: 2720, height: 1530, fx: 2228.25, fy: 2229.85, cx: 1343.71, cy: 763.87, k: [0.398365, 0.605261, -3.798652, 7.162467] },
  { camera: "Osmo Pocket 1", width: 3840, height: 2160, fx: 3614.07, fy: 3613.61, cx: 1879.11, cy: 1050.08, k: [0.415635, 0.950736, -10.069481, 29.428986] },
  // GoPro
  { camera: "HERO10 Black", width: 2327, height: 1080, fx: 971.14, fy: 930.52, cx: 1115.63, cy: 545.61, k: [0.278106, -0.014399, 0.03243, 0.000678] },
  { camera: "HERO10 Black", width: 2704, height: 1520, fx: 1610.39, fy: 1610.99, cx: 1350.63, cy: 733.01, k: [0.019637, 0.150897, -0.247484, 0.149337] },
  { camera: "HERO10 Black", width: 2704, height: 2028, fx: 1307.38, fy: 1307.44, cx: 1369.89, cy: 982.39, k: [0.024095, 0.117837, -0.176482, 0.094447] },
  { camera: "HERO10 Black", width: 3277, height: 1520, fx: 1339.79, fy: 1284.02, cx: 1585.05, cy: 762.66, k: [0.251851, -0.079227, 0.223826, -0.11353] },
  { camera: "HERO10 Black", width: 3840, height: 2160, fx: 1796.32, fy: 1797.22, cx: 1919.37, cy: 1063.17, k: [0.034214, 0.067673, -0.07409, 0.029944] },
  { camera: "HERO10 Black", width: 4654, height: 2160, fx: 1906.5, fy: 1831.58, cx: 2285.49, cy: 1083.77, k: [0.258821, -0.142521, 0.375788, -0.225594] },
  { camera: "HERO10 Black", width: 5120, height: 3840, fx: 2448.52, fy: 2450.85, cx: 2563.23, cy: 1922.41, k: [0.348527, 0.043874, 0.267322, -0.129448] },
  { camera: "HERO10 Black", width: 5312, height: 2988, fx: 2136.98, fy: 2448.54, cx: 2659.79, cy: 1490.94, k: [-0.002403, 0.04299, -0.056297, 0.017947] },
  { camera: "HERO10 Black", width: 5312, height: 3984, fx: 2373.25, fy: 2374.16, cx: 2685.65, cy: 1992.62, k: [0.032858, 0.055737, -0.038399, 0.006865] },
  { camera: "HERO10 Black", width: 6438, height: 2988, fx: 2670.28, fy: 2565.43, cx: 3126.81, cy: 1468.9, k: [0.269672, -0.011762, 0.019233, 0.035104] },
  { camera: "HERO11 Black", width: 1280, height: 1120, fx: 614.74, fy: 615.0, cx: 636.86, cy: 549.34, k: [0.030556, 0.058792, -0.033807, 0.004499] },
  { camera: "HERO11 Black", width: 1920, height: 1440, fx: 850.93, fy: 851.23, cx: 955.46, cy: 703.68, k: [0.048114, 0.014463, 0.015456, -0.016796] },
  { camera: "HERO11 Black", width: 2464, height: 2156, fx: 1102.44, fy: 1102.18, cx: 1232.84, cy: 1073.35, k: [0.035231, 0.038361, -0.018703, 0.000285] },
  { camera: "HERO11 Black", width: 2704, height: 2028, fx: 1118.6, fy: 1123.51, cx: 1396.22, cy: 995.95, k: [0.172691, -0.232, 0.221177, -0.084668] },
  { camera: "HERO11 Black", width: 3840, height: 2160, fx: 1796.32, fy: 1797.22, cx: 1919.37, cy: 1063.17, k: [0.034214, 0.067673, -0.07409, 0.029944] },
  { camera: "HERO11 Black", width: 4000, height: 3000, fx: 1532.42, fy: 1759.68, cx: 2046.7, cy: 1440.71, k: [0.343091, -0.171042, 0.227882, -0.056556] },
  { camera: "HERO11 Black", width: 5312, height: 2988, fx: 2532.61, fy: 2537.19, cx: 2658.31, cy: 1501.14, k: [0.350297, 0.030718, 0.2982, -0.159002] },
  { camera: "HERO11 Black", width: 5312, height: 3984, fx: 2547.21, fy: 2549.2, cx: 2664.41, cy: 1990.71, k: [0.407613, -0.264065, 0.906954, -0.566931] },
  { camera: "HERO11 Black", width: 5312, height: 4648, fx: 2357.12, fy: 2356.14, cx: 2676.85, cy: 2319.61, k: [0.031396, 0.059741, -0.043367, 0.009924] },
  { camera: "HERO11 Black Mini", width: 2704, height: 2028, fx: 1127.96, fy: 1125.52, cx: 1412.83, cy: 993.27, k: [0.165942, -0.174391, 0.136134, -0.044421] },
  { camera: "HERO11 Black Mini", width: 3840, height: 2160, fx: 1825.74, fy: 1827.61, cx: 1920.7, cy: 1077.66, k: [0.420621, -0.342121, 1.080258, -0.694567] },
  { camera: "HERO11 Black Mini", width: 4000, height: 3000, fx: 1908.46, fy: 1907.86, cx: 1997.63, cy: 1500.21, k: [0.394327, -0.14021, 0.552293, -0.25844] },
  { camera: "HERO12 Black", width: 1920, height: 1080, fx: 855.65, fy: 836.62, cx: 987.15, cy: 537.95, k: [0.217786, -0.295069, 0.324649, -0.125789] },
  { camera: "HERO12 Black", width: 2704, height: 2028, fx: 1197.76, fy: 1171.43, cx: 1427.0, cy: 1013.77, k: [0.177899, -0.121172, 0.086744, -0.020275] },
  { camera: "HERO12 Black", width: 3840, height: 3360, fx: 1835.17, fy: 1833.51, cx: 1916.33, cy: 1679.12, k: [0.036075, 0.083997, -0.086138, 0.029156] },
  { camera: "HERO12 Black", width: 4000, height: 3000, fx: 1763.41, fy: 1764.05, cx: 2012.66, cy: 1477.37, k: [0.06206, 0.010173, -0.017016, 0.008848] },
  { camera: "HERO13 Black", width: 4000, height: 3000, fx: 1957.93, fy: 1958.93, cx: 1996.05, cy: 1481.96, k: [-0.038096, 0.29231, -0.390469, 0.185746] },
  { camera: "HERO13 Black", width: 5312, height: 2988, fx: 1931.72, fy: 1934.72, cx: 2662.38, cy: 1483.4, k: [-0.006453, 0.221034, -0.137319, 0.015219] },
  { camera: "HERO5 Black", width: 1280, height: 960, fx: 561.62, fy: 560.75, cx: 642.1, cy: 470.8, k: [0.043433, 0.069963, -0.087129, 0.032053] },
  { camera: "HERO5 Black", width: 1920, height: 1080, fx: 1686.62, fy: 1693.84, cx: 981.78, cy: 522.79, k: [0.059408, -0.05787, 0.470103, -0.95579] },
  { camera: "HERO5 Black", width: 1920, height: 1440, fx: 838.28, fy: 838.64, cx: 965.26, cy: 720.25, k: [0.061632, -0.012402, 0.018789, -0.007591] },
  { camera: "HERO5 Black", width: 2704, height: 2028, fx: 1455.96, fy: 1439.63, cx: 1350.86, cy: 1013.68, k: [0.332259, 0.105952, 0.121239, -0.014258], frameReadoutTime: 33.37 },
  { camera: "HERO5 Black", width: 2704, height: 1520, fx: 1465.57, fy: 1462.94, cx: 1353.51, cy: 760.25, k: [0.334849, 0.12804, 0.07835, 0.022413], frameReadoutTime: 33.37 },
  { camera: "HERO5 Black", width: 3840, height: 2160, fx: 1755.15, fy: 1755.15, cx: 1926.46, cy: 1091.85, k: [0.042619, 0.03617, -0.033799, 0.012477], frameReadoutTime: 16.68 },
  { camera: "HERO5 Black", width: 4000, height: 3000, fx: 1755.24, fy: 1755.13, cx: 2005.01, cy: 1509.34, k: [0.044405, 0.019468, -0.004477, -0.002043], frameReadoutTime: 33.37 },
  { camera: "HERO6 Black", width: 1920, height: 1080, fx: 1036.62, fy: 1035.88, cx: 962.73, cy: 538.38, k: [0.348271, 0.02119, 0.417019, -0.311337] },
  { camera: "HERO6 Black", width: 2704, height: 1520, fx: 1449.39, fy: 1443.72, cx: 1349.84, cy: 753.14, k: [0.346861, 0.056907, 0.215824, -0.081172] },
  { camera: "HERO6 Black", width: 2704, height: 2028, fx: 1455.96, fy: 1439.63, cx: 1350.86, cy: 1013.68, k: [0.332259, 0.105952, 0.121239, -0.014258], frameReadoutTime: 8.34 },
  { camera: "HERO6 Black", width: 3840, height: 2160, fx: 1755.15, fy: 1755.15, cx: 1926.46, cy: 1091.85, k: [0.042619, 0.03617, -0.033799, 0.012477], frameReadoutTime: 8.34 },
  { camera: "HERO6 Black", width: 4000, height: 3000, fx: 1755.24, fy: 1755.13, cx: 2005.01, cy: 1509.34, k: [0.044405, 0.019468, -0.004477, -0.002043], frameReadoutTime: 11.11 },
  { camera: "HERO7 Black", width: 1280, height: 720, fx: 649.46, fy: 661.88, cx: 634.24, cy: 360.78, k: [0.021015, 0.134219, -0.216379, 0.155582] },
  { camera: "HERO7 Black", width: 1920, height: 1080, fx: 1000.51, fy: 1018.03, cx: 962.61, cy: 538.05, k: [0.346497, 0.050487, 0.195096, -0.056046] },
  { camera: "HERO7 Black", width: 1920, height: 1440, fx: 1011.71, fy: 1017.91, cx: 960.9, cy: 724.67, k: [0.346988, 0.009954, 0.49558, -0.405653] },
  { camera: "HERO7 Black", width: 2704, height: 1520, fx: 1380.57, fy: 1397.18, cx: 1349.16, cy: 742.54, k: [0.341523, 0.057787, 0.280127, -0.189222] },
  { camera: "HERO7 Black", width: 2704, height: 2028, fx: 1411.03, fy: 1415.02, cx: 1350.32, cy: 1020.72, k: [0.322799, 0.28791, -0.456474, 0.560453] },
  { camera: "HERO7 Black", width: 3840, height: 2160, fx: 1287.95, fy: 1292.11, cx: 1456.21, cy: 1092.56, k: [0.103782, -0.01685, -0.004617, 0.002083], frameReadoutTime: 11.11 },
  { camera: "HERO7 Black", width: 4000, height: 3000, fx: 1746.44, fy: 1745.46, cx: 1990.21, cy: 1510.68, k: [0.051183, 0.021251, -0.013999, 0.002687] },
  { camera: "HERO8 Black", width: 1920, height: 1080, fx: 1001.61, fy: 1015.25, cx: 957.29, cy: 540.78, k: [0.309733, 0.287167, -0.548996, 0.777199] },
  { camera: "HERO8 Black", width: 2704, height: 1520, fx: 1735.36, fy: 1756.1, cx: 1359.45, cy: 769.49, k: [0.328633, 0.125131, 0.315787, -0.518028] },
  { camera: "HERO8 Black", width: 2704, height: 2028, fx: 1780.73, fy: 1786.08, cx: 1351.25, cy: 1009.53, k: [0.32859, 0.234318, -0.23477, 0.383644] },
  { camera: "HERO8 Black", width: 3840, height: 2160, fx: 2001.35, fy: 2006.65, cx: 1922.98, cy: 1085.05, k: [0.332083, 0.111435, 0.142853, -0.063747] },
  { camera: "HERO8 Black", width: 4000, height: 3000, fx: 2093.09, fy: 2091.96, cx: 1997.75, cy: 1500.21, k: [0.330969, 0.126214, 0.07179, 0.027008] },
  { camera: "HERO9 Black", width: 2704, height: 1520, fx: 1141.72, fy: 1138.78, cx: 1370.53, cy: 728.83, k: [0.1548, -0.229482, 0.232963, -0.093335] },
  { camera: "HERO9 Black", width: 2704, height: 2028, fx: 1323.13, fy: 1322.7, cx: 1508.98, cy: 995.16, k: [0.006742, 0.120973, -0.161869, 0.066069] },
  { camera: "HERO9 Black", width: 3840, height: 2160, fx: 2872.16, fy: 2873.51, cx: 1919.53, cy: 1075.97, k: [0.341894, 0.151087, -0.227994, 0.582021] },
  { camera: "HERO9 Black", width: 5120, height: 3840, fx: 2448.52, fy: 2450.85, cx: 2563.23, cy: 1922.41, k: [0.348527, 0.043874, 0.267322, -0.129448] },
  { camera: "HERO9 Black", width: 5120, height: 2880, fx: 3233.92, fy: 3249.56, cx: 2537.22, cy: 1325.51, k: [0.32971, 0.208219, -0.202949, 0.35679] },
  { camera: "HERO9 Black", width: 5312, height: 2988, fx: 2532.61, fy: 2537.19, cx: 2658.31, cy: 1501.14, k: [0.350297, 0.030718, 0.2982, -0.159002] },
  { camera: "HERO9 Black", width: 5312, height: 3984, fx: 2373.25, fy: 2374.16, cx: 2685.65, cy: 1992.62, k: [0.032858, 0.055737, -0.038399, 0.006865] },
  { camera: "Max", width: 1920, height: 1440, fx: 1021.01, fy: 1021.18, cx: 960.19, cy: 723.21, k: [0.352067, 0.116857, 0.092432, 0.003912] },
  { camera: "Max", width: 1920, height: 1080, fx: 834.71, fy: 834.24, cx: 961.09, cy: 537.86, k: [0.064608, 0.03914, -0.041374, 0.014899] },
  { camera: "Max", width: 4096, height: 1344, fx: 3894.24, fy: 3307.66, cx: 2008.53, cy: 645.65, k: [-2.779883, 10.492751, -17.514705, 10.639044], frameReadoutTime: 33.37 },
  // Insta360
  { camera: "Ace", width: 1920, height: 1080, fx: 1292.14, fy: 1291.14, cx: 962.18, cy: 541.52, k: [0.280031, 0.247562, -0.848804, 1.562381] },
  { camera: "Ace Pro", width: 1920, height: 1080, fx: 942.23, fy: 942.09, cx: 964.73, cy: 541.92, k: [0.079314, 0.028069, -0.013032, -0.000867] },
  { camera: "Ace Pro", width: 3840, height: 2160, fx: 1342.29, fy: 1195.45, cx: 1942.32, cy: 1074.27, k: [0.037072, 0.034372, 0.23728, -0.118127] },
  { camera: "Ace Pro", width: 4032, height: 3024, fx: 1850.81, fy: 1850.03, cx: 1983.26, cy: 1513.56, k: [0.060598, -0.03446, 0.006944, -0.004351] },
  { camera: "GO 2", width: 1920, height: 1080, fx: 1104.49, fy: 1103.57, cx: 980.89, cy: 526.19, k: [-0.035152, -0.081026, 0.127554, -0.075802] },
  { camera: "GO 2", width: 2560, height: 1440, fx: 1484.75, fy: 1471.65, cx: 1280.64, cy: 718.67, k: [0.417797, -0.217068, 0.717966, -0.313291] },
  { camera: "GO 2", width: 2688, height: 2688, fx: 1333.23, fy: 1333.63, cx: 1364.26, cy: 1335.28, k: [-0.049716, -0.018261, 0.011029, -0.007193], frameReadoutTime: 16.88 },
  { camera: "GO 2", width: 2880, height: 2880, fx: 1324.17, fy: 1325.39, cx: 1462.18, cy: 1430.04, k: [-0.046452, -0.017263, 0.011745, -0.008128], frameReadoutTime: 23.52 },
  { camera: "GO 3S", width: 3072, height: 2304, fx: 1602.08, fy: 1602.61, cx: 1533.8, cy: 1182.2, k: [0.133843, -0.208871, 0.155145, 0.01817] },
  { camera: "ONE R", width: 3072, height: 1728, fx: 1310.18, fy: 1309.98, cx: 1571.43, cy: 901.38, k: [0.05447, -0.016515, 0.005659, 0.004235] },
  { camera: "ONE R", width: 3840, height: 2160, fx: 2406.26, fy: 2406.47, cx: 1922.6, cy: 1063.92, k: [0.12345, -0.234318, 0.575784, -0.484294] },
  { camera: "ONE R", width: 4352, height: 2448, fx: 1845.26, fy: 1844.33, cx: 2233.16, cy: 1276.76, k: [0.06435, -0.039325, 0.035252, -0.009306] },
  { camera: "ONE R", width: 5312, height: 2988, fx: 2205.44, fy: 2204.18, cx: 2749.82, cy: 1567.75, k: [0.073916, -0.033415, 0.03675, -0.012264] },
  { camera: "ONE RS", width: 3840, height: 2160, fx: 2127.48, fy: 2123.61, cx: 1905.28, cy: 1080.71, k: [0.067002, 0.029223, -0.043105, 0.027638] },
  { camera: "X4", width: 3840, height: 2160, fx: 1223.32, fy: 1228.3, cx: 1912.0, cy: 1120.61, k: [0.350945, 0.096667, 0.065601, 0.020494] },
];

const extensionPresets: LensPreset[] = [];

export function registerLensPresets(presets: LensPreset[]): void {
  extensionPresets.push(...presets);
}

export function findLensPreset(cameraModel: string | undefined, width: number, height: number): LensPreset | undefined {
  if (!cameraModel) return undefined;

  const allPresets = [...extensionPresets, ...builtinPresets];
  // 去掉空格/连字符/下划线后再比较，解决 "OsmoAction4" vs "Osmo Action 4" 类问题
  const normalize = (s: string) => s.toLowerCase().replace(/[\s\-_]/g, "");
  const modelNorm = normalize(cameraModel);

  const matches = (preset: LensPreset) => {
    const presetNorm = normalize(preset.camera);
    return modelNorm.includes(presetNorm) || presetNorm.includes(modelNorm);
  };

  // 完全分辨率匹配
  const exact = allPresets.find(p => matches(p) && p.width === width && p.height === height);
  if (exact) return exact;

  // 同相机、最近分辨率
  const sameCamera = allPresets.filter(p => matches(p));
  if (sameCamera.length === 0) return undefined;

  // pick closest by aspect ratio first, then resolution
  const targetAspect = width / height;
  const best = sameCamera.reduce((a, b) => {
    const da = Math.abs(a.width / a.height - targetAspect);
    const db = Math.abs(b.width / b.height - targetAspect);
    if (Math.abs(da - db) < 0.01) {
      return Math.abs(a.width - width) < Math.abs(b.width - width) ? a : b;
    }
    return da < db ? a : b;
  });

  // scale focal length + principal point to target resolution
  const sx = width / best.width;
  const sy = height / best.height;
  return {
    ...best,
    width,
    height,
    fx: best.fx * sx,
    fy: best.fy * sy,
    cx: best.cx * sx,
    cy: best.cy * sy,
  };
}
