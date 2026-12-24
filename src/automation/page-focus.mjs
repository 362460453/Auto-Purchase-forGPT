// 只给当前调试连接对应的业务标签提供输入焦点。浏览器连接和跨域表单连接不单独设置。
const backgroundPages = new WeakSet();

export async function tabVisible(page) {
  const {result} = await page.command('Runtime.evaluate', {
    expression:'document.visibilityState === "visible"', returnByValue:true,
  });
  if (typeof result?.value !== 'boolean') throw new Error('无法确认任务标签是否可见');
  return result.value;
}

export async function preparePageInput(page) {
  if (backgroundPages.has(page)) return;
  try {
    // 未选中的标签可能一直不响应鼠标移动。页面内焦点随调试连接释放，不改变系统当前应用。
    await page.command('Emulation.setFocusEmulationEnabled', {enabled:true});
    backgroundPages.add(page);
  } catch (error) {
    // 老内核不支持后台焦点时，仅在目标标签确实隐藏的情况下激活。断连、终止等异常照常上报。
    if (!/wasn't found|not found|not supported|unsupported|unknown method|not implemented/i.test(error.message)) throw error;
    if (!await tabVisible(page)) await page.command('Page.bringToFront');
  }
}

// 原生缩放由浏览器选中的标签处理。先恢复真实可见性，避免把快捷键发给其他标签。
export async function withNativeTab(page, action) {
  const restore = backgroundPages.has(page);
  if (restore) {
    await page.command('Emulation.setFocusEmulationEnabled', {enabled:false});
    backgroundPages.delete(page);
  }
  try {
    return await action();
  } finally {
    if (restore) await preparePageInput(page);
  }
}
