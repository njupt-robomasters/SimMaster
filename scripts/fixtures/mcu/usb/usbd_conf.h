#pragma once

#include "main.h"
#include <string.h>
#include <stdint.h>

#define USE_USBD_COMPOSITE
#define USBD_CMPSIT_ACTIVATE_CDC 1U
#define USBD_MAX_NUM_INTERFACES (2U * CDC_PORTS)
#define USBD_MAX_SUPPORTED_CLASS CDC_PORTS
#define USBD_MAX_NUM_CONFIGURATION 1U
#define USBD_MAX_STR_DESC_SIZ 256U
#define USBD_SELF_POWERED 1U
#define USBD_DEBUG_LEVEL 0U
#define USBD_malloc usb_alloc
#define USBD_free usb_free
#define USBD_memcpy memcpy
#define USBD_memset memset
#define USBD_Delay HAL_Delay
#define USBD_UsrLog(...)
#define USBD_ErrLog(...)
#define USBD_DbgLog(...)

void *usb_alloc(uint32_t size);
void usb_free(void *p);
