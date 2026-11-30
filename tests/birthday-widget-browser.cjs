// Browser regression with synthetic customer data; never signs into production or sends messages.
const { chromium } = require('playwright');
const fs=require('fs');
const root=require('path').resolve(__dirname,'..')+'/';
(async()=>{
 const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
 const html=fs.readFileSync(root+'Eye/Dart Eye.html','utf8');
 const start=html.indexOf('<article class="widget-card">',html.indexOf('<!-- 2.'));
 const card=html.slice(start,html.indexOf('</article>',start)+10);
 for(const width of [370,480,767,768,1280]){
  const page=await browser.newPage({viewport:{width,height:800}});
  await page.setContent(`<html dir="rtl"><head><meta charset="UTF-8"><style>${fs.readFileSync(root+'Eye/dart.css','utf8')} body{margin:0;padding:12px;background:#fffaf3} .widget-card{max-width:100%;box-sizing:border-box} </style></head><body>${card}</body></html>`);
  await page.evaluate(()=>{
   const RealDate=Date;window.Date=class extends RealDate{constructor(...args){super(...(args.length?args:['2026-11-30T19:00:00Z']))} static now(){return new RealDate('2026-11-30T19:00:00Z').getTime()}};
   window.customersData=[{id:'1',clientId:'DR-1',clientName:'معاذ محمد',birthday:'2008-11-30',phone1:'01000000000'},{id:'2',clientId:'DR-2',clientName:'أحمد محمد',birthday:'2004-12-02'}];
   window.dartIsActive=()=>true;window.dartEsc=x=>String(x||'');window.dartClientAgeLabel=()=>18;window.dartCurrentMonthlyOrders=()=>0;window.DartState={read:()=>[]};
  });
  await page.addScriptTag({path:root+'Eye/dart-traffic-analytics.js'});
  if(await page.locator('.bday-item').count()!==1)throw Error('Today customer missing');
  await page.locator('.bday-checkbox').check();
  await page.evaluate(()=>window.DartBirthdayWidget.render());
  if(!await page.locator('.bday-checkbox').isChecked())throw Error('Refresh lost selection');
  await page.selectOption('#birthdayViewFilter','today');
  if(!(await page.locator('#birthdayWindowLabel').innerText()).includes('1 عميل'))throw Error('Today count');
  await page.evaluate(()=>{window.customersData=window.customersData.slice(1);window.DartBirthdayWidget.render()});
  if(!await page.locator('#sendBdayBtn').isDisabled())throw Error('Empty should not send');
  await page.selectOption('#birthdayViewFilter','nearest');
  if(!(await page.locator('#birthdayWindowLabel').innerText()).includes('2026-12-02'))throw Error('Nearest date');
  if(!await page.locator('.bday-checkbox').isDisabled())throw Error('Future should not send');
  if(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth))throw Error(`Page overflow at ${width}`);
  await page.close();console.log(`PASS birthday browser at ${width}: filters, count, selection, future send guard and no page overflow`);
 }
 await browser.close();
})().catch(e=>{console.error(e);process.exit(1)});
