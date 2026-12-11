import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { SerialPort } = require('serialport');
const express = require('express');
const cors = require('cors');
const { ThermalPrinter, PrinterTypes } = require("node-thermal-printer");
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const app = express();

// This bridge controls local hardware (scale, printer) and is only ever meant
// to be called by the POS frontend running on this same machine — never from
// another device on the network. Lock CORS down to that local frontend so an
// unrelated webpage open in the cashier's browser can't silently POST to it.
const ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
  'http://localhost:5173',   // Vite dev server
  'http://127.0.0.1:5173',
  'http://froyo.nextgensolu.com',   // hosted POS frontend
  'https://froyo.nextgensolu.com',
  ...(process.env.EXTRA_ORIGINS ? process.env.EXTRA_ORIGINS.split(',').map(s => s.trim()) : [])
];
// Chrome asks permission (via a preflight header) before a website may call a
// program on this PC. Answer "yes" — the origin check below still applies.
app.use((req, res, next) => {
  if (req.headers['access-control-request-private-network']) {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  next();
});
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || ALLOWED_ORIGINS.includes(origin)) {
      callback(null, true);
    } else {
      console.warn(`[CORS] Blocked request from origin: ${origin} (add it to ALLOWED_ORIGINS or EXTRA_ORIGINS)`);
      callback(new Error('Not allowed by CORS'));
    }
  }
}));
app.use(express.json());

// Printer names are passed into a PowerShell command below — only allow the
// characters real Windows printer names use, so a crafted name can't break out
// of the quoted string and run arbitrary commands.
const PRINTER_NAME_PATTERN = /^[\w .()-]{1,100}$/;

// --- SCALE SETTINGS (override with environment variables, no code edits needed) ---
// SCALE_PORT      e.g. COM3, COM4
// SCALE_BAUD      e.g. 9600, 2400, 4800
// SCALE_PARITY    none | even | odd
// SCALE_DATABITS  8 | 7
// SCALE_POLL_CMD  for scales that only answer when asked, e.g. "W\r" or "P" or "\x05"
// SCALE_DEBUG     set to 1 to log every raw byte the scale sends
const SCALE_PORT = process.env.SCALE_PORT || 'COM3';
const SCALE_BAUD = Number(process.env.SCALE_BAUD || 9600);
const SCALE_PARITY = process.env.SCALE_PARITY || 'none';
const SCALE_DATABITS = Number(process.env.SCALE_DATABITS || 8);
const SCALE_POLL_CMD = process.env.SCALE_POLL_CMD
  ? process.env.SCALE_POLL_CMD.replace(/\\r/g, '\r').replace(/\\n/g, '\n').replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
  : null;
const SCALE_DEBUG = process.env.SCALE_DEBUG === '1';

let port = null;
let currentWeight = "0.000";
let rxBuffer = '';
let lastRawFrame = null;
let lastDataAt = null;
let bytesReceived = 0;
let pollTimer = null;

console.log('Smart Scale Bridge ready (PowerShell Mode)...');

// Pull a weight out of one frame from the scale. Handles formats like:
//   "ST,GS,+  1.234kg"   "  0.560 kg"   "W:00125"   "1,250"   "-0.005"
function parseWeight(frame) {
  // Drop control characters (STX/ETX etc.) but keep the text
  const clean = frame.replace(/[\x00-\x1F\x7F]/g, ' ');
  // Prefer a number with a decimal part (dot or comma), otherwise any integer
  const dec = clean.match(/([-+]?)\s*(\d+[.,]\d+)/);
  if (dec) return (dec[1] === '-' ? '-' : '') + dec[2].replace(',', '.');
  const int = clean.match(/([-+]?)\s*(\d+)/);
  if (int) return (int[1] === '-' ? '-' : '') + int[2];
  return null;
}

function handleFrame(frame) {
  if (!frame.trim()) return;
  lastRawFrame = frame;
  const w = parseWeight(frame);
  if (SCALE_DEBUG) console.log(`[SCALE] frame: ${JSON.stringify(frame)} -> ${w}`);
  if (w !== null) currentWeight = w;
}

function resetScaleState() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  port = null;
  rxBuffer = '';
  currentWeight = "0.000";
}

// --- SCALE ENDPOINTS ---
app.get('/list-ports', async (req, res) => {
  try {
    const ports = await SerialPort.list();
    res.json(ports.map(p => ({ path: p.path, manufacturer: p.manufacturer, friendlyName: p.friendlyName })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/connect', (req, res) => {
  if (port && port.isOpen) return res.json({ status: 'already_connected', port: SCALE_PORT });
  currentWeight = "0.000";
  rxBuffer = '';
  bytesReceived = 0;
  lastRawFrame = null;

  try {
    port = new SerialPort({
      path: SCALE_PORT,
      baudRate: SCALE_BAUD,
      dataBits: SCALE_DATABITS,
      parity: SCALE_PARITY,
      stopBits: 1,
      autoOpen: false
    });

    // Read raw bytes ourselves instead of ReadlineParser. Scales end lines with
    // \r\n, \r, \n or ETX (0x03) — a parser waiting for "\r\n" never fires on
    // a scale that only sends "\r", which is the most common reason the weight
    // stays at 0.000.
    port.on('data', (chunk) => {
      bytesReceived += chunk.length;
      lastDataAt = new Date();
      if (SCALE_DEBUG) console.log(`[SCALE] raw hex: ${chunk.toString('hex')}  text: ${JSON.stringify(chunk.toString('latin1'))}`);

      rxBuffer += chunk.toString('latin1');
      const parts = rxBuffer.split(/[\r\n\x03]+/);
      rxBuffer = parts.pop(); // keep the unfinished tail
      parts.forEach(handleFrame);

      // Scale with no line ending at all: parse what we have and start over
      if (rxBuffer.length > 64) {
        handleFrame(rxBuffer);
        rxBuffer = '';
      }
    });

    port.on('error', (err) => console.error('Serial Port Error:', err.message));
    port.on('close', () => {
      console.log(`Scale port ${SCALE_PORT} closed`);
      resetScaleState();
    });

    port.open((err) => {
      if (err) {
        console.error('Serial Port Open Error:', err.message);
        resetScaleState();
        return res.status(500).json({ error: err.message, port: SCALE_PORT });
      }
      console.log(`POS grabbed ${SCALE_PORT} @ ${SCALE_BAUD} ${SCALE_DATABITS}${SCALE_PARITY[0].toUpperCase()}1`);

      if (SCALE_POLL_CMD) {
        pollTimer = setInterval(() => {
          if (port && port.isOpen) port.write(SCALE_POLL_CMD);
        }, 300);
      }
      res.json({ status: 'connected', port: SCALE_PORT });
    });
  } catch (err) {
    console.error('Serial Port Creation Error:', err.message);
    resetScaleState();
    res.status(500).json({ error: err.message });
  }
});

app.get('/disconnect', (req, res) => {
  if (port && port.isOpen) {
    port.close(() => {
      console.log(`POS released ${SCALE_PORT}`);
      res.json({ status: 'disconnected' });
    });
  } else {
    res.json({ status: 'not_connected' });
  }
});

app.get('/weight', (req, res) => {
  res.json({ weight: currentWeight, connected: !!(port && port.isOpen) });
});

// Open http://localhost:5001/scale-status in a browser to see what's happening
app.get('/scale-status', (req, res) => {
  res.json({
    port: SCALE_PORT,
    baudRate: SCALE_BAUD,
    dataBits: SCALE_DATABITS,
    parity: SCALE_PARITY,
    pollCommand: SCALE_POLL_CMD ? JSON.stringify(SCALE_POLL_CMD) : null,
    connected: !!(port && port.isOpen),
    bytesReceived,
    lastDataAt,
    lastRawFrame,
    pendingBuffer: rxBuffer,
    currentWeight
  });
});

// --- PRINTER ENDPOINTS (POWERSHELL BASED) ---
app.get('/list-printers', (req, res) => {
  console.log('Fetching system printers via PowerShell...');
  exec('powershell "Get-Printer | Select-Object -ExpandProperty Name"', (error, stdout) => {
    if (error) {
      console.error('PowerShell Error:', error);
      return res.status(500).json({ error: error.message });
    }
    const printers = stdout.split('\r\n')
      .map(name => name.trim())
      .filter(name => name.length > 0)
      .map(name => ({ name }));

    console.log(`Found ${printers.length} printers.`);
    res.json(printers);
  });
});
app.post('/print', async (req, res) => {
  const {
    order_number, restaurant_name, items, subtotal, tax, cgst, sgst, roundOff, totalQty, discount, containerCharge, total, header_text, footer_text, printer_name
  } = req.body;
  const targetPrinter = printer_name || "eSSAE pos-80";
  if (!PRINTER_NAME_PATTERN.test(targetPrinter)) {
    return res.status(400).json({ error: 'Invalid printer name' });
  }
  console.log(`[DEBUG] Attempting to print to: "${targetPrinter}"`);
  // We set a dummy interface to prevent the "No interface" error
  let printer = new ThermalPrinter({
    type: PrinterTypes.EPSON,
    interface: 'printer:dummy'
  });
  try {
    printer.alignCenter();
    printer.setTextDoubleHeight();
    printer.setTextDoubleWidth();
    printer.println(restaurant_name || "Myfroyoland");
    printer.setTextNormal();
    printer.println(header_text || "");
    printer.println("GSTIN : 33AALCV1498H1ZZ");
    printer.drawLine();
    printer.alignLeft();
    printer.println(`Bill: ${order_number || 'N/A'}`);
    printer.println(`Date: ${new Date().toLocaleString()}`);
    printer.drawLine();
    printer.tableCustom([
      { text: "Item", align: "LEFT", width: 0.5 },
      { text: "Qty", align: "CENTER", width: 0.2 },
      { text: "Price", align: "RIGHT", width: 0.3 }
    ]);
    printer.drawLine();
    if (items && Array.isArray(items)) {
      items.forEach(item => {
        printer.tableCustom([
          { text: item.item_name, align: "LEFT", width: 0.5 },
          { text: String(item.quantity), align: "CENTER", width: 0.2 },
          { text: String(item.amount), align: "RIGHT", width: 0.3 }
        ]);
      });
    }
    printer.drawLine();
    // Use leftRight to format the totals block like the receipt image
    printer.leftRight(`Total Qty: ${totalQty || '0.000'}`, `Sub Total   ${subtotal}`);

    if (Number(discount) > 0) {
      printer.leftRight("", `Discount Fixed  (-${discount})`);
    }
    if (Number(containerCharge) > 0) {
      printer.leftRight("", `Container Charge   (-${containerCharge})`);
    }
    const getTaxRate = (taxAmt) => {
      const t = Number(taxAmt);
      if (!t) return 0;
      const a1 = Number(subtotal) - Number(discount || 0) - Number(containerCharge || 0);
      const a2 = Number(subtotal);

      if (a1 > 0) {
        const p = Number(((t / a1) * 100).toFixed(2));
        if ([2.5, 4, 5, 6, 9, 12, 14, 18, 28].includes(p)) return p;
      }
      if (a2 > 0) {
        const p = Number(((t / a2) * 100).toFixed(2));
        if ([2.5, 4, 5, 6, 9, 12, 14, 18, 28].includes(p)) return p;
      }
      return a1 > 0 ? Number(((t / a1) * 100).toFixed(1)) : 0;
    };

    if (Number(cgst) > 0) {
      const pct = getTaxRate(cgst);
      const label = pct > 0 ? `CGST @${pct} ${pct}%` : "CGST";
      printer.leftRight("", `${label.padEnd(13)}  ${cgst}`);
    }
    if (Number(sgst) > 0) {
      const pct = getTaxRate(sgst);
      const label = pct > 0 ? `SGST @${pct} ${pct}%` : "SGST";
      printer.leftRight("", `${label.padEnd(13)}  ${sgst}`);
    }

    printer.drawLine();
    printer.leftRight("", `Round off    ${Number(roundOff) >= 0 ? '+' : ''}${roundOff || '0.00'}`);

    printer.setTextDoubleHeight();
    printer.leftRight("", `Grand Total  Rs ${total}`);
    printer.setTextNormal();
    printer.drawLine();
    printer.alignCenter();
    printer.println(footer_text || "Thank you!");
    printer.cut();
    const receiptText = printer.getText();
    const tempFile = path.join(process.cwd(), 'temp_receipt.txt');

    fs.writeFileSync(tempFile, receiptText);
    // PowerShell command with proper quoting
    const psCommand = `powershell -Command "Get-Content -Path '${tempFile}' | Out-Printer -Name '${targetPrinter}'"`;

    console.log(`[DEBUG] Running command: ${psCommand}`);
    exec(psCommand, (error, stdout, stderr) => {
      if (error) {
        console.error('[DEBUG] Execution Error:', error);
        return res.status(500).json({ error: "Windows Print Error", details: stderr || error.message });
      }
      console.log(`[DEBUG] Successfully sent to printer: ${targetPrinter}`);
      res.json({ status: 'printed' });
    });
  } catch (error) {
    console.error("[DEBUG] Print Logic Error:", error);
    res.status(500).json({ error: "Bridge Internal Error", details: error.message });
  }
});
const PORT = 5001;
// Bind to localhost only — this bridge should never be reachable from other
// devices on the network, only from the POS frontend on this same machine.
app.listen(PORT, '127.0.0.1', () => {
  console.log(`Scale Bridge running on http://localhost:${PORT}`);
  console.log(`Scale config: ${SCALE_PORT} @ ${SCALE_BAUD} baud, ${SCALE_DATABITS} data bits, parity ${SCALE_PARITY}${SCALE_POLL_CMD ? `, polling with ${JSON.stringify(SCALE_POLL_CMD)}` : ''}`);
});
