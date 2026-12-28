import './vendor/jszip-3.10.1.min.js';

const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const ms = 'http://schemas.microsoft.com/office';
const rich = ms + '/spreadsheetml/2017/richdata';
const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

function excelParts(add, images) {
  const count = images.length;
  const entries = render => images.map((_,i) => render(i)).join('');
  const rel = ms + '/2017/06/relationships/';
  // vm 从 1 起算，元数据、富值和图片关系表中的位置从 0 起算。缺图行不占用位置。
  add('metadata.xml', office+'/sheetMetadata', 'openxmlformats-officedocument.spreadsheetml.sheetMetadata',
    `<metadata xmlns="${main}" xmlns:xlrd="${rich}">
    <metadataTypes count="1"><metadataType name="XLRICHVALUE" minSupportedVersion="120000" copy="1" pasteAll="1" pasteValues="1" merge="1" splitFirst="1" rowColShift="1" clearFormats="1" clearComments="1" assign="1" coerce="1"/></metadataTypes>
    <futureMetadata name="XLRICHVALUE" count="${count}">${entries(i=>`<bk><extLst><ext uri="{3e2802c4-a4d2-4d8b-9148-e3be6c30e623}"><xlrd:rvb i="${i}"/></ext></extLst></bk>`)}</futureMetadata>
    <valueMetadata count="${count}">${entries(i=>`<bk><rc t="1" v="${i}"/></bk>`)}</valueMetadata></metadata>`);
  add('richData/richValueRel.xml', ms+'/2022/10/relationships/richValueRel', 'ms-excel.richvaluerel',
    `<richValueRels xmlns="${ms}/spreadsheetml/2022/richvaluerel" xmlns:r="${office}">${entries(i=>`<rel r:id="rId${i+1}"/>`)}</richValueRels>`);
  add('richData/rdrichvalue.xml', rel+'rdRichValue', 'ms-excel.rdrichvalue',
    `<rvData xmlns="${rich}" count="${count}">${entries(i=>`<rv s="0"><v>${i}</v><v>5</v></rv>`)}</rvData>`);
  add('richData/rdrichvaluestructure.xml', rel+'rdRichValueStructure', 'ms-excel.rdrichvaluestructure',
    `<rvStructures xmlns="${rich}" count="1"><s t="_localImage"><k n="_rvRel:LocalImageIdentifier" t="i"/><k n="CalcOrigin" t="i"/></s></rvStructures>`);
  const keys = ['Self','DisplayString','Flags','Format','SubLabel','Attribution','Icon','Display','CanonicalPropertyNames','ClassificationId'];
  add('richData/rdRichValueTypes.xml', rel+'rdRichValueTypes', 'ms-excel.rdrichvaluetypes',
    `<rvTypesInfo xmlns="${rich}2" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="x" xmlns:x="${main}"><global><keyFlags>${keys.map(k=>
      `<key name="_${k}">${k==='Self'?'<flag name="ExcludeFromFile" value="1"/>':''}<flag name="ExcludeFromCalcComparison" value="1"/></key>`).join('')}</keyFlags></global></rvTypesInfo>`);
}

// ExcelJS 只支持浮动绘图。在本地生成的空白工作簿中补齐单元格图片部件，不解析外部文件。
export async function embedImages(buffer, {sheetId, images}) {
  if (!images.length) return buffer;
  const zip = await globalThis.JSZip.loadAsync(buffer);
  const types = [], relations = [];
  const add = (path,type,mime,xml) => {
    zip.file('xl/'+path,xml);
    types.push(`<Override PartName="/xl/${path}" ContentType="application/vnd.${mime}+xml"/>`);
    relations.push(`<Relationship Id="imgPart${relations.length+1}" Type="${type}" Target="${path}"/>`);
  };
  excelParts(add,images);
  const path = `xl/worksheets/sheet${sheetId}.xml`;
  const positions = new Map(images.map(({address},i)=>[address,i+1]));
  const xml = await zip.file(path).async('string');
  zip.file(path,xml.replace(/<c r="([A-Z]+\d+)"[^>]* t="e">/g,(tag,address)=>{
    if (!positions.has(address)) return tag;
    const vm = positions.get(address);
    positions.delete(address);
    return tag.slice(0,-1)+` vm="${vm}">`;
  }));
  if (positions.size) throw new Error('截图单元格未匹配');
  const links = images.map(({bytes},i)=>{
    const path = `media/image${i+1}.png`;
    zip.file('xl/'+path,bytes,{compression:'STORE'});
    return `<Relationship Id="rId${i+1}" Type="${office}/image" Target="../${path}"/>`;
  });
  zip.file('xl/richData/_rels/richValueRel.xml.rels',
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${links.join('')}</Relationships>`);
  const manifest = '[Content_Types].xml', rels = 'xl/_rels/workbook.xml.rels';
  zip.file(manifest,(await zip.file(manifest).async('string')).replace('</Types>',
    '<Default Extension="png" ContentType="image/png"/>'+types.join('')+'</Types>'));
  zip.file(rels,(await zip.file(rels).async('string')).replace('</Relationships>',relations.join('')+'</Relationships>'));
  return zip.generateAsync({type:'uint8array',compression:'DEFLATE'});
}
