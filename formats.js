// Fixed device templates. Only SRNO (the customer's serial number, called "RSN" in the bot) changes.
// Everything else in these templates is FIXED — do not change without the user's say-so.
const QRCode = require('qrcode');

const TEMPLATES = {
  STB: {
    label: 'Set-Top-Box (STB)',
    fixed: {
      MFRNAME: 'VVDN',
      MODELNO: 'JMSB200Av2',
      EAN: '8908023158000',
      MACID: '4485DADF3210',
      CHIPID: '1002B03E8BA24136'
    },
    // Field order matches the sample the user provided for this device.
    build(serial) {
      return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!--Document created by: RJIL http://jio.com -->',
        '<MFRNAME>' + this.fixed.MFRNAME + '</MFRNAME>',
        '<MODELNO>' + this.fixed.MODELNO + '</MODELNO>',
        '<SRNO>' + serial + '</SRNO>',
        '<EAN>' + this.fixed.EAN + '</EAN>',
        '<MACID>' + this.fixed.MACID + '</MACID>',
        '<CHIPID>' + this.fixed.CHIPID + '</CHIPID>'
      ].join('\n');
    }
  },
  ROUTER: {
    label: 'Router / IDU',
    fixed: {
      MFRNAME: 'Servercom',
      MODELNO: 'JIDU6401',
      EAN: '8908014230036',
      MACID: '8428D63CEA10',
      SSID: 'AirFiber-9ZEEDc',
      PWD: 'Thiedohfeiphi4Uu'
    },
    build(serial) {
      return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!--Document created by: RJIL http://jio.com -->',
        '<MFRNAME>' + this.fixed.MFRNAME + '</MFRNAME>',
        '<MODELNO>' + this.fixed.MODELNO + '</MODELNO>',
        '<SRNO>' + serial + '</SRNO>',
        '<EAN>' + this.fixed.EAN + '</EAN>',
        '<MACID>' + this.fixed.MACID + '</MACID>',
        '<SSID>' + this.fixed.SSID + '</SSID>',
        '<PWD>' + this.fixed.PWD + '</PWD>'
      ].join('\n');
    }
  }
};

// Basic sanity check on what the customer types as the serial number (RSN).
function isValidSerial(s) {
  return /^[A-Za-z0-9]{6,30}$/.test(String(s || '').trim());
}

// -> Buffer (PNG) of a QR code encoding the device's XML with this serial number.
async function buildSerialQr(deviceType, serial) {
  const tpl = TEMPLATES[deviceType];
  if (!tpl) throw new Error('Unknown device type: ' + deviceType);
  const xml = tpl.build(String(serial).trim());
  const qr = await QRCode.toBuffer(xml, { width: 600, margin: 2 });
  return { qr, xml, label: tpl.label };
}

module.exports = { TEMPLATES, isValidSerial, buildSerialQr };
