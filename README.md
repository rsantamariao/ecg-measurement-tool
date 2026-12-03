# ECG Measurement Tool

**Prototipo experimental no validado clínicamente.** Durante el desarrollo use solo ECG públicos o sintéticos. No emite diagnósticos.

Aplicación web estática para medir intervalos y amplitudes electrocardiográficas con cursores, en dos flujos: folio único con las 12 derivaciones (con plantilla de derivaciones) o una fotografía por derivación (con calibración por imagen). Incluye protocolo guiado de medición, resumen por derivación, QTc, índices de voltaje y tira de ritmo. Todo el procesamiento ocurre en el navegador: los archivos no se suben a ningún servidor, sin analítica ni telemetría.

Aplicación: https://rsantamariao.github.io/ecg-measurement-tool/

Este repositorio contiene solo los archivos de distribución. Dependencia incluida: PDF.js 4.10.38 (Apache-2.0, `vendor/PDFJS-LICENSE`).
