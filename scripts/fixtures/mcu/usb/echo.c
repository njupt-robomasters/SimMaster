/* Test firmware for the STM32Cube USB Device CDC class. The CubeMX board
 * startup, USB peripheral setup, PCD and DWC2 low-level driver come from rmpp.
 * Each CDC port echoes OUT -> IN, arming RX again only after TX completes. */
#include "usb_otg.h"
#include "usbd_core.h"
#include "usbd_cdc.h"
#include "usbd_composite_builder.h"

static USBD_HandleTypeDef usb;
static USBD_CDC_HandleTypeDef classes[CDC_PORTS];
static uint8_t rx[CDC_PORTS][CDC_DATA_HS_MAX_PACKET_SIZE];

void *usb_alloc(uint32_t size)
{
    return size <= sizeof(classes[0]) && usb.classId < CDC_PORTS ? &classes[usb.classId] : NULL;
}

void usb_free(void *p) { (void)p; }
void SysTick_Handler(void) { HAL_IncTick(); }
void USB_IRQ(void) { HAL_PCD_IRQHandler(&USB_HANDLE); }
void Error_Handler(void) { __disable_irq(); for (;;) __WFI(); }

void HAL_PCD_SetupStageCallback(PCD_HandleTypeDef *pcd)
{
    USBD_LL_SetupStage(&usb, (uint8_t *)pcd->Setup);
}

void HAL_PCD_DataInStageCallback(PCD_HandleTypeDef *pcd, uint8_t ep)
{
    USBD_LL_DataInStage(&usb, ep, pcd->IN_ep[ep].xfer_buff);
}

void HAL_PCD_DataOutStageCallback(PCD_HandleTypeDef *pcd, uint8_t ep)
{
    USBD_LL_DataOutStage(&usb, ep, pcd->OUT_ep[ep].xfer_buff);
}

void HAL_PCD_ResetCallback(PCD_HandleTypeDef *pcd)
{
    USBD_LL_SetSpeed(&usb, USBD_SPEED_FULL);
    USBD_LL_Reset(&usb);
}

void HAL_PCD_SOFCallback(PCD_HandleTypeDef *pcd) { USBD_LL_SOF(&usb); }
void HAL_PCD_SuspendCallback(PCD_HandleTypeDef *pcd) { USBD_LL_Suspend(&usb); }
void HAL_PCD_ResumeCallback(PCD_HandleTypeDef *pcd) { USBD_LL_Resume(&usb); }
void HAL_PCD_ConnectCallback(PCD_HandleTypeDef *pcd) { USBD_LL_DevConnected(&usb); }
void HAL_PCD_DisconnectCallback(PCD_HandleTypeDef *pcd) { USBD_LL_DevDisconnected(&usb); }

USBD_StatusTypeDef USBD_LL_Init(USBD_HandleTypeDef *dev)
{
    dev->pData = &USB_HANDLE;
    USB_HANDLE.pData = dev;
    USB_INIT();
    HAL_NVIC_SetPriority(USB_IRQN, 5, 0);
    HAL_NVIC_EnableIRQ(USB_IRQN);
    HAL_PCDEx_SetRxFiFo(&USB_HANDLE, 128);
    HAL_PCDEx_SetTxFiFo(&USB_HANDLE, 0, 48);
    for (uint8_t i = 1; i <= 2 * CDC_PORTS; i++) {
        HAL_PCDEx_SetTxFiFo(&USB_HANDLE, i, 32);
    }
    return USBD_OK;
}

static USBD_StatusTypeDef status(HAL_StatusTypeDef code)
{
    return code == HAL_OK ? USBD_OK : USBD_FAIL;
}

USBD_StatusTypeDef USBD_LL_DeInit(USBD_HandleTypeDef *dev) { return status(HAL_PCD_DeInit(dev->pData)); }
USBD_StatusTypeDef USBD_LL_Start(USBD_HandleTypeDef *dev) { return status(HAL_PCD_Start(dev->pData)); }
USBD_StatusTypeDef USBD_LL_Stop(USBD_HandleTypeDef *dev) { return status(HAL_PCD_Stop(dev->pData)); }

USBD_StatusTypeDef USBD_LL_OpenEP(USBD_HandleTypeDef *dev, uint8_t ep, uint8_t type, uint16_t len)
{
    return status(HAL_PCD_EP_Open(dev->pData, ep, len, type));
}

USBD_StatusTypeDef USBD_LL_CloseEP(USBD_HandleTypeDef *dev, uint8_t ep)
{
    return status(HAL_PCD_EP_Close(dev->pData, ep));
}

USBD_StatusTypeDef USBD_LL_FlushEP(USBD_HandleTypeDef *dev, uint8_t ep)
{
    return status(HAL_PCD_EP_Flush(dev->pData, ep));
}

USBD_StatusTypeDef USBD_LL_StallEP(USBD_HandleTypeDef *dev, uint8_t ep)
{
    return status(HAL_PCD_EP_SetStall(dev->pData, ep));
}

USBD_StatusTypeDef USBD_LL_ClearStallEP(USBD_HandleTypeDef *dev, uint8_t ep)
{
    return status(HAL_PCD_EP_ClrStall(dev->pData, ep));
}

USBD_StatusTypeDef USBD_LL_SetUSBAddress(USBD_HandleTypeDef *dev, uint8_t addr)
{
    return status(HAL_PCD_SetAddress(dev->pData, addr));
}

USBD_StatusTypeDef USBD_LL_Transmit(USBD_HandleTypeDef *dev, uint8_t ep, uint8_t *data, uint32_t size)
{
    return status(HAL_PCD_EP_Transmit(dev->pData, ep, data, size));
}

USBD_StatusTypeDef USBD_LL_PrepareReceive(USBD_HandleTypeDef *dev, uint8_t ep, uint8_t *data, uint32_t size)
{
    return status(HAL_PCD_EP_Receive(dev->pData, ep, data, size));
}

uint8_t USBD_LL_IsStallEP(USBD_HandleTypeDef *dev, uint8_t ep)
{
    PCD_HandleTypeDef *pcd = dev->pData;
    return ep & 0x80 ? pcd->IN_ep[ep & 0x7f].is_stall : pcd->OUT_ep[ep].is_stall;
}

uint32_t USBD_LL_GetRxDataSize(USBD_HandleTypeDef *dev, uint8_t ep)
{
    return HAL_PCD_EP_GetRxCount(dev->pData, ep);
}

void USBD_LL_Delay(uint32_t ms) { HAL_Delay(ms); }

static uint8_t *device(USBD_SpeedTypeDef speed, uint16_t *size)
{
    static uint8_t descriptor[20] = {
        18, 1, 0, 2, 0xef, 2, 1, 64, 0x83, 4, 0x40, 0x57, 0, 2, 1, 2, 3, 1
    };
    *size = 18;
    return descriptor;
}

static uint8_t *text(const char *s, uint16_t *size)
{
    static uint8_t out[128];
    USBD_GetString((uint8_t *)s, out, size);
    return out;
}

static uint8_t *lang(USBD_SpeedTypeDef speed, uint16_t *size)
{
    static uint8_t language[4] = {4, 3, 9, 4};
    *size = 4;
    return language;
}

static uint8_t *brand(USBD_SpeedTypeDef speed, uint16_t *size) { return text("SimMaster", size); }
static uint8_t *name(USBD_SpeedTypeDef speed, uint16_t *size) { return text("CubeCDC", size); }

static uint8_t *serial(USBD_SpeedTypeDef speed, uint16_t *size)
{
    uint32_t uid = HAL_GetUIDw0() + HAL_GetUIDw2();
    uint32_t mid = HAL_GetUIDw1();
    char value[13] = {0};
    for (int i = 0; i < 12; i++) {
        uint32_t word = i < 8 ? uid : mid;
        value[i] = "0123456789ABCDEF"[(word >> (28 - 4 * (i % 8))) & 15];
    }
    return text(value, size);
}

static int8_t init(void) { return USBD_CDC_SetRxBuffer(&usb, rx[usb.classId]); }
static int8_t deinit(void) { return USBD_OK; }
static int8_t control(uint8_t cmd, uint8_t *data, uint16_t len) { return USBD_OK; }

static int8_t echo(uint8_t *data, uint32_t *len)
{
    USBD_CDC_SetTxBuffer(&usb, data, *len, usb.classId);
    return USBD_CDC_TransmitPacket(&usb, usb.classId);
}

static int8_t complete(uint8_t *data, uint32_t *len, uint8_t ep)
{
    return USBD_CDC_ReceivePacket(&usb);
}

int main(void)
{
    static USBD_DescriptorsTypeDef descriptors = {device, lang, brand, name, serial, name, name};
    static USBD_CDC_ItfTypeDef callbacks = {init, deinit, control, echo, complete};
    static uint8_t endpoints[CDC_PORTS][3];
    HAL_Init();
    if (USBD_Init(&usb, &descriptors, 0) != USBD_OK) Error_Handler();
    for (uint8_t i = 0; i < CDC_PORTS; i++) {
        endpoints[i][0] = 0x81 + i;
        endpoints[i][1] = 0x01 + i;
        endpoints[i][2] = 0x81 + CDC_PORTS + i;
        if (USBD_CDC_RegisterInterface(&usb, &callbacks) != USBD_OK ||
            USBD_RegisterClassComposite(&usb, &USBD_CDC, CLASS_TYPE_CDC, endpoints[i]) != USBD_OK) {
            Error_Handler();
        }
    }
    if (USBD_Start(&usb) != USBD_OK) Error_Handler();
    for (;;) __WFI();
}
